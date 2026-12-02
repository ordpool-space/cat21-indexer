import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';

/** The OpenAPI document `/docs` and `/docs-json` serve, and the frontend client is generated from. */
export function createSwaggerDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('CAT-21 Backend')
    .setDescription('REST API for CAT-21 cat data with traits. Expand responses and click "Schema" to see full type information.')
    .setVersion('0.1.0')
    .build();
  return SwaggerModule.createDocument(app, config);
}

export function setupSwagger(app: INestApplication): void {
  SwaggerModule.setup('docs', app, createSwaggerDocument(app), {
    swaggerOptions: {
      defaultModelsExpandDepth: -1,
      defaultModelExpandDepth: 1,
      docExpansion: 'list',
      tryItOutEnabled: true,
    },
  });
}
