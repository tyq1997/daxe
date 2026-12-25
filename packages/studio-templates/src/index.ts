export {
  BUILTIN_DESIGN_PRESETS_DIR,
  BUILTIN_TEMPLATES_DIR,
  getBuiltinDesignPreset,
  getBuiltinTemplate,
  listBuiltinDesignPresets,
  listBuiltinTemplates,
  readBuiltinTemplateFiles,
  readTemplateFilesFromDir,
  type BuiltinTemplateRecord,
  type DesignPresetFilter,
} from './loader.ts';

export {
  applyDesignPresetToContent,
  buildDesignCssVarsBlock,
  buildTailwindThemeBlock,
  escapeTemplateValue,
  inferTemplateEscapeMode,
  renderTemplateFiles,
  renderTemplateString,
  resolveTemplateVariables,
  TemplatePathUnsafeError,
  TemplateVariableValidationError,
  type BuiltinTemplateVariables,
  type RenderTemplateStringOptions,
  type TemplateEscapeMode,
  type TemplateVariableIssue,
  type TemplateVariableValues,
} from './renderer.ts';

export {
  BUILTIN_URI_PREFIX,
  createBuiltinTemplateResolver,
  parseBuiltinTemplateUri,
} from './resolver.ts';
