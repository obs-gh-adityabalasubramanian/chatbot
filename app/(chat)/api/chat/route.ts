import {
  convertToModelMessages,
  createUIMessageStream,
  JsonToSseTransformStream,
  LanguageModelUsage,
  smoothStream,
  stepCountIs,
  streamText,
} from 'ai';
import { auth, type UserType } from '@/app/(auth)/auth';
import { type RequestHints, systemPrompt } from '@/lib/ai/prompts';
import {
  createStreamId,
  deleteChatById,
  getChatById,
  getMessageCountByUserId,
  getMessagesByChatId,
  saveChat,
  saveMessages,
} from '@/lib/db/queries';
import { convertToUIMessages, generateUUID } from '@/lib/utils';
import { generateTitleFromUserMessage } from '../../actions';
import { createDocument } from '@/lib/ai/tools/create-document';
import { updateDocument } from '@/lib/ai/tools/update-document';
import { requestSuggestions } from '@/lib/ai/tools/request-suggestions';
import { getWeather } from '@/lib/ai/tools/get-weather';
import { isProductionEnvironment } from '@/lib/constants';
import { myProvider } from '@/lib/ai/providers';
import { entitlementsByUserType } from '@/lib/ai/entitlements';
import { postRequestBodySchema, type PostRequestBody } from './schema';
import { geolocation } from '@vercel/functions';
import {
  createResumableStreamContext,
  type ResumableStreamContext,
} from 'resumable-stream';
import { after } from 'next/server';
import { ChatSDKError } from '@/lib/errors';
import type { ChatMessage } from '@/lib/types';
import type { ChatModel } from '@/lib/ai/models';
import type { VisibilityType } from '@/components/visibility-selector';
import { trace, context, SpanStatusCode } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { logger, tracer } from '@/otel-server';
import { recordChatRequest, recordHttpRequest } from '@/lib/metrics';

export const maxDuration = 60;

let globalStreamContext: ResumableStreamContext | null = null;

export function getStreamContext() {
  if (!globalStreamContext) {
    try {
      globalStreamContext = createResumableStreamContext({
        waitUntil: after,
      });
    } catch (error: any) {
      if (error.message.includes('REDIS_URL')) {
        console.log(
          ' > Resumable streams are disabled due to missing REDIS_URL',
        );
      } else {
        console.error(error);
      }
    }
  }

  return globalStreamContext;
}

export async function POST(request: Request) {
  const startTime = Date.now();
  const span = tracer.startSpan('chat.post');
  let selectedChatModel = 'unknown'; // Initialize for error handling
  let requestBody: PostRequestBody;

  // Set span in context
  trace.setSpan(context.active(), span);

  try {
    const json = await request.json();
    requestBody = postRequestBodySchema.parse(json);
  } catch (_) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'Invalid request body' });
    recordHttpRequest('POST', '/api/chat', 400, Date.now() - startTime);
    span.end();
    return new ChatSDKError('bad_request:api').toResponse();
  }

  try {
    const {
      id,
      message,
      selectedVisibilityType,
    }: {
      id: string;
      message: ChatMessage;
      selectedChatModel: ChatModel['id'];
      selectedVisibilityType: VisibilityType;
    } = requestBody;

    // Update the selectedChatModel variable for error handling
    selectedChatModel = requestBody.selectedChatModel;

    span.setAttributes({
      'chat.id': id,
      'chat.model': selectedChatModel,
      'chat.visibility': selectedVisibilityType,
    });

    logger.emit({
      severityNumber: SeverityNumber.INFO,
      severityText: 'INFO',
      body: 'Chat request received',
      attributes: {
        chatId: id,
        model: selectedChatModel,
        visibility: selectedVisibilityType,
      },
    });

    const session = await auth();

    if (!session?.user) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'Unauthorized' });
      recordHttpRequest('POST', '/api/chat', 401, Date.now() - startTime);

      logger.emit({
        severityNumber: SeverityNumber.WARN,
        severityText: 'WARN',
        body: 'Unauthorized chat request',
        attributes: { chatId: id },
      });

      return new ChatSDKError('unauthorized:chat').toResponse();
    }

    const userType: UserType = session.user.type;
    span.setAttributes({
      'user.id': session.user.id,
      'user.type': userType,
    });

    const messageCount = await getMessageCountByUserId({
      id: session.user.id,
      differenceInHours: 24,
    });

    if (messageCount > entitlementsByUserType[userType].maxMessagesPerDay) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'Rate limit exceeded' });
      recordHttpRequest('POST', '/api/chat', 429, Date.now() - startTime);

      logger.emit({
        severityNumber: SeverityNumber.WARN,
        severityText: 'WARN',
        body: 'Rate limit exceeded for user',
        attributes: {
          userId: session.user.id,
          messageCount,
          limit: entitlementsByUserType[userType].maxMessagesPerDay,
        },
      });

      return new ChatSDKError('rate_limit:chat').toResponse();
    }

    const chat = await getChatById({ id });

    if (!chat) {
      const title = await generateTitleFromUserMessage({
        message,
      });

      await saveChat({
        id,
        userId: session.user.id,
        title,
        visibility: selectedVisibilityType,
      });
    } else {
      if (chat.userId !== session.user.id) {
        return new ChatSDKError('forbidden:chat').toResponse();
      }
    }

    const messagesFromDb = await getMessagesByChatId({ id });
    const uiMessages = [...convertToUIMessages(messagesFromDb), message];

    const { longitude, latitude, city, country } = geolocation(request);

    const requestHints: RequestHints = {
      longitude,
      latitude,
      city,
      country,
    };

    await saveMessages({
      messages: [
        {
          chatId: id,
          id: message.id,
          role: 'user',
          parts: message.parts,
          attachments: [],
          createdAt: new Date(),
        },
      ],
    });

    const streamId = generateUUID();
    await createStreamId({ streamId, chatId: id });

    let finalUsage: LanguageModelUsage | undefined;

    const stream = createUIMessageStream({
      execute: ({ writer: dataStream }) => {
        const result = streamText({
          model: myProvider.languageModel(selectedChatModel),
          system: systemPrompt({ selectedChatModel, requestHints }),
          messages: convertToModelMessages(uiMessages),
          stopWhen: stepCountIs(5),
          experimental_activeTools:
            selectedChatModel === 'chat-model-reasoning'
              ? []
              : [
                  'getWeather',
                  'createDocument',
                  'updateDocument',
                  'requestSuggestions',
                ],
          experimental_transform: smoothStream({ chunking: 'word' }),
          tools: {
            getWeather,
            createDocument: createDocument({ session, dataStream }),
            updateDocument: updateDocument({ session, dataStream }),
            requestSuggestions: requestSuggestions({
              session,
              dataStream,
            }),
          },
          experimental_telemetry: {
            isEnabled: isProductionEnvironment,
            functionId: 'stream-text',
          },
          onFinish: ({ usage }) => {
            finalUsage = usage;
            dataStream.write({ type: 'data-usage', data: usage });
          },
        });

        result.consumeStream();

        dataStream.merge(
          result.toUIMessageStream({
            sendReasoning: true,
          }),
        );
      },
      generateId: generateUUID,
      onFinish: async ({ messages }) => {
        await saveMessages({
          messages: messages.map((message) => ({
            id: message.id,
            role: message.role,
            parts: message.parts,
            createdAt: new Date(),
            attachments: [],
            chatId: id,
          })),
        });
      },
      onError: () => {
        return 'Oops, an error occurred!';
      },
    });

    const streamContext = getStreamContext();

    if (streamContext) {
      return new Response(
        await streamContext.resumableStream(streamId, () =>
          stream.pipeThrough(new JsonToSseTransformStream()),
        ),
      );
    } else {
      const duration = Date.now() - startTime;
      recordChatRequest(selectedChatModel, 'success', duration);
      recordHttpRequest('POST', '/api/chat', 200, duration);

      span.setStatus({ code: SpanStatusCode.OK });
      span.setAttributes({
        'chat.response.duration_ms': duration,
        'chat.response.status': 'success',
      });

      logger.emit({
        severityNumber: SeverityNumber.INFO,
        severityText: 'INFO',
        body: 'Chat request completed successfully',
        attributes: {
          chatId: id,
          userId: session.user.id,
          model: selectedChatModel,
          duration,
        },
      });

      return new Response(stream.pipeThrough(new JsonToSseTransformStream()));
    }
  } catch (error) {
    const duration = Date.now() - startTime;
    span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
    recordChatRequest(selectedChatModel, 'error', duration);
    recordHttpRequest('POST', '/api/chat', 500, duration);

    logger.emit({
      severityNumber: SeverityNumber.ERROR,
      severityText: 'ERROR',
      body: 'Unhandled error in chat API',
      attributes: {
        error: (error as Error).message,
        duration,
      },
    });

    if (error instanceof ChatSDKError) {
      return error.toResponse();
    }

    console.error('Unhandled error in chat API:', error);
    return new ChatSDKError('offline:chat').toResponse();
  } finally {
    span.end();
  }
}

export async function DELETE(request: Request) {
  const span = tracer.startSpan('chat.delete');
  trace.setSpan(context.active(), span);

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');

  if (!id) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'Missing chat ID' });
    span.end();
    return new ChatSDKError('bad_request:api').toResponse();
  }

  span.setAttributes({ 'chat.id': id });

  const session = await auth();

  if (!session?.user) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'Unauthorized' });
    span.end();
    return new ChatSDKError('unauthorized:chat').toResponse();
  }

  span.setAttributes({ 'user.id': session.user.id });

  const chat = await getChatById({ id });

  if (chat.userId !== session.user.id) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'Forbidden' });
    span.end();
    return new ChatSDKError('forbidden:chat').toResponse();
  }

  const deletedChat = await deleteChatById({ id });

  span.setStatus({ code: SpanStatusCode.OK });
  logger.emit({
    severityNumber: SeverityNumber.INFO,
    severityText: 'INFO',
    body: 'Chat deleted successfully',
    attributes: {
      chatId: id,
      userId: session.user.id,
    },
  });

  span.end();
  return Response.json(deletedChat, { status: 200 });
}
