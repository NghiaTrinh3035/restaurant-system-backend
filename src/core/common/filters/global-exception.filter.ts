import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import { ThrottlerException } from '@nestjs/throttler';
import { ApiResponseDto } from '../../dto/api-response.dto';

const RATE_LIMIT_MESSAGE =
  'Hệ thống nhận thấy quá nhiều yêu cầu từ bạn. Vui lòng thử lại sau giây lát!';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    const { status, message, data } = this.resolveExceptionPayload(exception);
    const apiResponse = new ApiResponseDto(false, message, data);

    response.status(status).json(apiResponse);
  }

  private resolveExceptionPayload(exception: unknown): {
    status: number;
    message: string;
    data: unknown;
  } {
    if (exception instanceof ThrottlerException) {
      return {
        status: HttpStatus.TOO_MANY_REQUESTS,
        message: RATE_LIMIT_MESSAGE,
        data: null,
      };
    }

    if (exception instanceof HttpException) {
      return this.resolveHttpException(exception);
    }

    if (exception instanceof Error) {
      // Tránh làm lộ cấu trúc DB hoặc thông tin nhạy cảm ở production
      const isDev = process.env.NODE_ENV === 'development';
      const message = isDev
        ? exception.message
        : 'Đã có lỗi hệ thống xảy ra. Vui lòng thử lại sau!';
      console.error('Unhandled System Exception:', exception);
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message,
        data: null,
      };
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
      data: null,
    };
  }

  private resolveHttpException(exception: HttpException): {
    status: number;
    message: string;
    data: unknown;
  } {
    const status = exception.getStatus();
    if (status === Number(HttpStatus.TOO_MANY_REQUESTS)) {
      return { status, message: RATE_LIMIT_MESSAGE, data: null };
    }

    const exceptionResponse = exception.getResponse();
    if (typeof exceptionResponse === 'string') {
      return { status, message: exceptionResponse, data: null };
    }

    let message = 'Internal server error';
    let data: unknown = null;
    if (exceptionResponse && typeof exceptionResponse === 'object') {
      const resObj = exceptionResponse as Record<string, unknown>;
      if (Array.isArray(resObj.message) && typeof resObj.message[0] === 'string') {
        message = resObj.message[0];
      } else if (typeof resObj.message === 'string') {
        message = resObj.message;
      }
      if (resObj.error !== undefined) {
        data = resObj.error;
      }
    }

    return { status, message, data };
  }
}
