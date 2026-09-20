import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  console.log('Testing AppModule Boot...');
  try {
    const app = await NestFactory.createApplicationContext(AppModule);
    console.log('Boot successful!');
    await app.close();
  } catch (err: any) {
    console.error('Boot failed:', err.message);
  }
}
bootstrap();
