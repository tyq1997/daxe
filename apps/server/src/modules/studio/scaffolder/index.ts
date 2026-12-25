export {
  DesignPresetListQuerySchema,
  EnvCheckBodySchema,
  ImportLocalProjectBodySchema,
  ScaffoldFromTemplateBodySchema,
  StudioScaffolderError,
  TemplateListQuerySchema,
  type DesignPresetListQuery,
  type EnvCheckBody,
  type ImportLocalProjectBody,
  type ImportLocalProjectInput,
  type ScaffoldFromTemplateBody,
  type ScaffoldFromTemplateInput,
  type StudioScaffolderErrorCode,
  type TemplateListQuery,
} from './schemas.ts';

export {
  assertDirectoryWritableForScaffold,
  resolveSafeOutputFilePath,
  validateImportDirectoryPath,
  validateTargetDirectoryPath,
  type PathSafetyOptions,
} from './path-safety.ts';

export {
  checkStudioEnvironment,
  parseSemverVersion,
  satisfiesMinVersion,
  type CheckStudioEnvOptions,
  type StudioEnvCheckResult,
  type ToolEnvStatus,
  type ToolExecFn,
  type ToolProbeOutput,
} from './env-check.ts';

export {
  defaultGitRunner,
  initGitRepository,
  type GitCommandResult,
  type GitInitResult,
  type GitRunner,
  type InitGitOptions,
} from './git-init.ts';

export {
  defaultInstallRunner,
  installProjectDependencies,
  type InstallDependenciesOptions,
  type InstallDependenciesResult,
  type InstallLogEntry,
  type InstallRunner,
} from './deps-install.ts';

export {
  ScaffoldProgressStore,
  type ScaffoldProgressEventName,
  type ScaffoldTaskStatus,
} from './progress.ts';

export {
  buildInstallCommand,
  buildScriptCommand,
  buildStudioDesignMarkdown,
  buildStudioProjectConfigForTemplate,
  buildStudioRulesMarkdown,
  deriveCommandsFromScripts,
  inferServiceRoleForProjectType,
  serializeProjectConfig,
  slugifyProjectName,
  type BuildTemplateProjectConfigInput,
} from './project-files.ts';

export {
  createDefaultProjectDetectorRegistry,
  detectAndPrepareLocalImport,
  detectPackageManager,
  inspectLocalDirectory,
  nodeWebDetector,
  ProjectDetectorRegistry,
  staticWebDetector,
  viteWebDetector,
  type DirectoryInspectContext,
  type LocalProjectImportOptions,
  type LocalProjectImportResult,
  type PackageJsonSummary,
  type ProjectDetectionCandidate,
  type ProjectDetector,
} from './importer.ts';

export {
  StudioScaffolderService,
  type ImportLocalProjectResult,
  type ScaffoldFromTemplateResult,
  type StudioMemoryWriteResult,
  type StudioProjectLinkResult,
  type StudioScaffolderContext,
  type StudioScaffolderServiceDeps,
} from './service.ts';

export {
  registerStudioScaffolderRoutes,
  type StudioScaffolderRoutesDeps,
} from './routes.ts';
