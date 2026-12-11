import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { ApiResponseDto, PaginationMetaDto } from '../../dto/api-response.dto';
import { Reflector } from '@nestjs/core';
import { RESPONSE_MESSAGE } from '../decorators/response-message.decorator';

export interface Response<T> {
  data: T;
}

@Injectable()
export class TransformInterceptor<T>
  implements NestInterceptor<T, ApiResponseDto<T>>
{
  constructor(private reflector: Reflector) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler<T>,
  ): Observable<ApiResponseDto<T>> {
    const customMessage = this.reflector.get<string>(RESPONSE_MESSAGE, context.getHandler());
    const responseMessage = customMessage !== undefined ? customMessage : 'Request successful';

    return next.handle().pipe(
      map((data: unknown): ApiResponseDto<T> => {
        if (data && typeof data === 'object') {
          const record = data as Record<string, unknown>;
          if ('success' in record && 'message' in record) {
            return data as ApiResponseDto<T>;
          }

          if ('items' in record && 'meta' in record) {
            return new ApiResponseDto<T>(
              true,
              responseMessage,
              (record.items !== undefined ? record.items : null) as T | null,
              record.meta as PaginationMetaDto | null | undefined,
            );
          }

          if ('data' in record && 'meta' in record) {
            return new ApiResponseDto<T>(
              true,
              responseMessage,
              (record.data !== undefined ? record.data : null) as T | null,
              record.meta as PaginationMetaDto | null | undefined,
            );
          }
        }

        return new ApiResponseDto<T>(
          true,
          responseMessage,
          (data !== undefined ? data : null) as T | null,
        );
      }),
    );
  }
}

