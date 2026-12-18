import { Controller, Get, HttpStatus } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service';

@ApiTags('Health')
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get('health')
  @ApiOperation({ summary: 'Health check endpoint' })
  @ApiResponse({ status: 200, description: 'Microservice health status' })
  getHealth() {
    return this.appService.getHealth();
  }

  @Get('version')
  @ApiOperation({ summary: 'Version endpoint' })
  @ApiResponse({ status: 200, description: 'Microservice version information' })
  getVersion() {
    return this.appService.getVersion();
  }

  @Get('test-ocr')
  testOCR(): { message: string; status: HttpStatus } {
    return { message: 'OCR test successful', status: HttpStatus.OK };
  }
}
