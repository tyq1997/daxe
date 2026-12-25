import { z } from 'zod';

export * from './common.ts';
export * from './project-config.ts';
export * from './adapter.ts';
export * from './bridge.ts';
export * from './registry.ts';
export * from './templates.ts';
export * from './design-preset.ts';

import { StudioProjectConfigSchema } from './project-config.ts';
import {
  ExecutionContextSchema,
  PreviewTargetSchema,
  StudioBuildResultSchema,
  StudioDiagnosticSchema,
  StudioRuntimeStatusSchema,
  StudioScreenshotRectSchema,
  StudioScreenshotResultSchema,
} from './adapter.ts';
import {
  ElementSelectionPayloadSchema,
  StudioAnnotationSchema,
  StudioBridgeMessageSchema,
  StudioHostToPreviewMessageSchema,
  StudioPreviewToHostMessageSchema,
} from './bridge.ts';
import { ProjectTypeDescriptorSchema } from './registry.ts';
import {
  TemplateManifestSchema,
  TemplateQuerySchema,
  TemplateRegistryEntrySchema,
  TemplateRegistryIndexSchema,
  TemplateSourceDescriptorSchema,
  TemplateVersionSchema,
} from './templates.ts';
import { DesignPresetSchema } from './design-preset.ts';

/** Studio 核心契约 Schema 注册表：供 JSON Schema 导出、文档与 MCP 工具复用。 */
export const studioSchemas = {
  projectConfig: StudioProjectConfigSchema,
  executionContext: ExecutionContextSchema,
  previewTarget: PreviewTargetSchema,
  diagnostic: StudioDiagnosticSchema,
  buildResult: StudioBuildResultSchema,
  runtimeStatus: StudioRuntimeStatusSchema,
  screenshotRect: StudioScreenshotRectSchema,
  screenshotResult: StudioScreenshotResultSchema,
  elementSelection: ElementSelectionPayloadSchema,
  annotation: StudioAnnotationSchema,
  hostToPreviewMessage: StudioHostToPreviewMessageSchema,
  previewToHostMessage: StudioPreviewToHostMessageSchema,
  bridgeMessage: StudioBridgeMessageSchema,
  projectTypeDescriptor: ProjectTypeDescriptorSchema,
  templateSourceDescriptor: TemplateSourceDescriptorSchema,
  templateManifest: TemplateManifestSchema,
  templateVersion: TemplateVersionSchema,
  templateRegistryEntry: TemplateRegistryEntrySchema,
  templateRegistryIndex: TemplateRegistryIndexSchema,
  templateQuery: TemplateQuerySchema,
  designPreset: DesignPresetSchema,
} as const;

export type StudioSchemaName = keyof typeof studioSchemas;

/** 导出全部 Studio 契约的 JSON Schema（draft 2020-12），供文档、表单与校验工具使用。 */
export function toStudioJsonSchemas(): Record<StudioSchemaName, Record<string, unknown>> {
  const out = {} as Record<StudioSchemaName, Record<string, unknown>>;
  for (const [name, schema] of Object.entries(studioSchemas) as [StudioSchemaName, z.ZodType][]) {
    out[name] = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  }
  return out;
}
