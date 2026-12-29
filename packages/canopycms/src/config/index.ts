/**
 * CanopyCMS Configuration Module
 *
 * This module provides types, schemas, and utilities for configuring CanopyCMS.
 *
 * @example
 * ```ts
 * import { defineCanopyConfig, type FieldConfig } from 'canopycms'
 * ```
 */

export type {
  // Field types
  PrimitiveFieldType,
  FieldType,
  ContentFormat,
  MediaAdapterKind,
  // Permission types
  PermissionLevel,
  PermissionTarget,
  PathPermission,
  // Field configs
  SelectOption,
  ReferenceOption,
  FieldConfig,
  BlockConfig,
  BlockFieldConfig,
  SelectFieldConfig,
  ReferenceFieldConfig,
  ReferenceOptionSort,
  ImageFieldConfig,
  MarkdownFieldConfig,
  MdxAllowlist,
  MdxComponentAllow,
  MdxPropAllow,
  MdxPropValues,
  ImageFieldValue,
  ObjectFieldConfig,
  InlineGroupFieldConfig,
  CustomFieldConfig,
  // Schema types
  EntrySchema,
  BranchSchema,
  EntryTypeConfig,
  EntryTypeUnavailable,
  CollectionConfig,
  RootCollectionConfig,
  // Media
  MediaConfig,
  // Editor
  CanopyEditorConfig,
  EditorPreviewConfig,
  // Config types
  BranchSharingConfig,
  DefaultBranchAccess,
  DefaultPathAccess,
  DefaultPathAccessLevel,
  DefaultPathAccessLevels,
  DefaultBaseBranch,
  DefaultRemoteName,
  DefaultRemoteUrl,
  GitBotAuthorName,
  GitBotAuthorEmail,
  GithubTokenEnvVar,
  CanopyOperatingMode,
  ContentRoot,
  SourceRoot,
  CanopyConfig,
  CanopyConfigInput,
  CanopyConfigFragment,
  FlatSchemaItem,
  CanopyClientConfig,
  ClientOnlyFields,
  EditorSignInProps,
  EditorSessionObserverProps,
  // Save-time validation hook
  EntryValidationIssue,
  ValidateEntryInput,
  ValidateEntryHook,
} from './types'

export { primitiveFieldTypes, fieldTypes } from './types'

export { CanopyConfigSchema, getConfigDefaults, DEFAULT_PROD_WORKSPACE } from './schemas/config'
export {
  fieldSchema,
  blockSchema,
  selectOptionSchema,
  referenceOptionSchema,
  imageFieldSchema,
} from './schemas/field'
export { collectionSchema, entryTypeSchema, relativePathSchema } from './schemas/collection'
export { permissionTargetSchema, pathPermissionSchema } from './schemas/permissions'
export { mediaSchema } from './schemas/media'
export { s3MediaFromEnv, type S3MediaEnvValues } from './s3-media-from-env'

export { flattenSchema, normalizePathValue } from './flatten'
export { validateCanopyConfig, ensureSelectFieldsHaveOptions } from './validation'
export { defineCanopyConfig, composeCanopyConfig, type CanopyConfigAuthoring } from './helpers'
