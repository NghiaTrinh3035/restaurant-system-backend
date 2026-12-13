import { applyDecorators, SetMetadata, UseInterceptors } from '@nestjs/common';
import {
  EdgeCacheInterceptor,
  PUBLIC_EDGE_CACHE_TTL_KEY,
} from '../interceptors/edge-cache.interceptor';

/**
 * Gắn Cache-Control public (s-maxage) cho các GET API danh mục công khai không chứa dữ liệu cá nhân.
 */
export const PublicEdgeCache = (sMaxAgeSeconds = 60) =>
  applyDecorators(
    SetMetadata(PUBLIC_EDGE_CACHE_TTL_KEY, sMaxAgeSeconds),
    UseInterceptors(EdgeCacheInterceptor),
  );
