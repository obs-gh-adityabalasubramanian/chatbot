import { trace, context, SpanStatusCode } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { logger, tracer } from '@/otel-server';

export interface LogAttributes {
  [key: string]: string | number | boolean | undefined;
}

export interface LogOptions {
  level?: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
  attributes?: LogAttributes;
}

/**
 * Log a message with automatic trace correlation
 */
export function logWithTrace(message: string, options: LogOptions = {}) {
  const { level = 'INFO', attributes = {} } = options;
  
  const activeSpan = trace.getActiveSpan();
  const spanContext = activeSpan?.spanContext();
  
  const logAttributes: LogAttributes = {
    ...attributes,
  };
  
  // Add trace and span IDs if available
  if (spanContext) {
    logAttributes.traceId = spanContext.traceId;
    logAttributes.spanId = spanContext.spanId;
  }
  
  const severityMap = {
    DEBUG: SeverityNumber.DEBUG,
    INFO: SeverityNumber.INFO,
    WARN: SeverityNumber.WARN,
    ERROR: SeverityNumber.ERROR,
  };
  
  logger.emit({
    severityNumber: severityMap[level],
    severityText: level,
    body: message,
    attributes: logAttributes,
  });
}

/**
 * Create a traced function wrapper that automatically creates spans
 */
export function withTracing<T extends (...args: any[]) => any>(
  operationName: string,
  fn: T,
  options: { attributes?: LogAttributes } = {}
): T {
  return ((...args: Parameters<T>) => {
    const span = tracer.startSpan(operationName);
    
    try {
      trace.setSpan(context.active(), span);
      
      if (options.attributes) {
        span.setAttributes(options.attributes);
      }
      
      const result = fn(...args);
      
      // Handle async functions
      if (result instanceof Promise) {
        return result
          .then((value) => {
            span.setStatus({ code: SpanStatusCode.OK });
            return value;
          })
          .catch((error) => {
            span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
            throw error;
          })
          .finally(() => {
            span.end();
          });
      }
      
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
      throw error;
    } finally {
      if (!(fn(...args) instanceof Promise)) {
        span.end();
      }
    }
  }) as T;
}

/**
 * Add attributes to the current active span
 */
export function addSpanAttributes(attributes: LogAttributes) {
  const activeSpan = trace.getActiveSpan();
  if (activeSpan) {
    activeSpan.setAttributes(attributes);
  }
}

/**
 * Set the status of the current active span
 */
export function setSpanStatus(status: 'OK' | 'ERROR', message?: string) {
  const activeSpan = trace.getActiveSpan();
  if (activeSpan) {
    if (status === 'OK') {
      activeSpan.setStatus({ code: SpanStatusCode.OK });
    } else {
      activeSpan.setStatus({ code: SpanStatusCode.ERROR, message });
    }
  }
}

/**
 * Create a child span for a specific operation
 */
export function createChildSpan(operationName: string, attributes?: LogAttributes) {
  const span = tracer.startSpan(operationName);
  trace.setSpan(context.active(), span);
  
  if (attributes) {
    span.setAttributes(attributes);
  }
  
  return span;
}
