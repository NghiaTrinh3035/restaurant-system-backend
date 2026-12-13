import { NestFactory, Reflector } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';

// Đảm bảo toàn bộ Date/log trong Node.js vận hành theo múi giờ Việt Nam ngay từ lúc khởi động
process.env.TZ = 'Asia/Ho_Chi_Minh';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';

import { TransformInterceptor } from './core/common/interceptors/transform.interceptor';
import { GlobalExceptionFilter } from './core/common/filters/global-exception.filter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  app.set('trust proxy', 1);
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.use(compression({ threshold: 1024 }));
  // Enable cookie parser
  app.use(cookieParser());

  // Parse CORS origins from .env (credentials: true requires explicit origin list, never wildcard '*')
  const corsOrigins = configService.getOrThrow<string[]>('app.corsAllowedOrigins');

  // Enable CORS
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
  });

  // Global API Prefix
  app.setGlobalPrefix('api');

  // Global Interceptor and Filter
  app.useGlobalInterceptors(new TransformInterceptor(app.get(Reflector)));
  app.useGlobalFilters(new GlobalExceptionFilter());

  // Global Validation Pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  if (configService.get<string>('NODE_ENV') !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Restaurant Reservation API')
      .setDescription('The Restaurant Reservation Management System API description')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const documentFactory = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, documentFactory);
  }

  const port = configService.getOrThrow<number>('PORT');
  app.enableShutdownHooks();
  const httpServer = await app.listen(port);
  // Giữ keep-alive lâu hơn timeout mặc định (~90s) của cloudflared để tránh đóng socket giữa chừng
  httpServer.keepAliveTimeout = 95_000;
  httpServer.headersTimeout = 96_000;
}
void bootstrap();
