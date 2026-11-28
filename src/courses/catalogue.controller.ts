import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { CatalogueService } from './catalogue.service.js';
import { CatalogueQuery, PageQuery } from './course.dto.js';
import { FeatureFlagGuard, RequireFeature } from '../remote-config/feature-flag.guard.js';

@Controller()
@UseGuards(FeatureFlagGuard)
@RequireFeature('courses_enabled')
export class CatalogueController {
  constructor(private readonly catalogue: CatalogueService) {}
  @Get('categories') categories(@Query() query: PageQuery) { return this.catalogue.categories(query); }
  @Get('courses') courses(@Query() query: CatalogueQuery) { return this.catalogue.courses(query); }
  @Get('courses/:courseId') course(@Param('courseId', ParseUUIDPipe) id: string) { return this.catalogue.course(id); }
  @Get('courses/:courseId/lessons') lessons(@Param('courseId', ParseUUIDPipe) id: string, @Query() query: PageQuery) { return this.catalogue.lessons(id, query); }
}
