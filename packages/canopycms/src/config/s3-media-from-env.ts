import type { MediaConfig } from './types'

export interface S3MediaEnvValues {
  bucket: string | undefined
  region: string | undefined
  /** Pass it when your deployment sets an upload URL; once passed, it is required like the others. */
  uploadUrl?: string | undefined
}

/**
 * `media` for a site whose deployment supplies the asset bucket through environment variables: the
 * S3 store when every value passed is set, `undefined` (the local dev store) when none is, and a
 * throw when only some are, since that server would start and then fail at the first upload. An
 * empty string counts as unset.
 *
 * Pass each value as a literal `process.env.X` read, never `process.env[name]`: the editor page
 * imports the config file, and a browser bundle can replace only the literal form. Every value must
 * come from a variable without a `NEXT_PUBLIC_` prefix. A constant, or one the browser can read, is
 * a partial set there.
 *
 * @example
 * media: s3MediaFromEnv({
 *   bucket: process.env.ASSET_BUCKET,
 *   region: process.env.ASSET_REGION,
 *   uploadUrl: process.env.ASSET_UPLOAD_URL,
 * })
 */
export function s3MediaFromEnv(values: S3MediaEnvValues): MediaConfig | undefined {
  const { bucket, region, uploadUrl } = values
  const entries = Object.entries({
    bucket,
    region,
    ...('uploadUrl' in values ? { uploadUrl } : {}),
  })
  const set = entries.filter(([, value]) => value).map(([name]) => name)
  const missing = entries.filter(([, value]) => !value).map(([name]) => name)

  if (set.length === 0) return undefined
  if (missing.length > 0 || !bucket || !region) {
    throw new Error(
      `CanopyCMS: s3MediaFromEnv got ${set.join(', ')} but not ${missing.join(', ')}. Set the ` +
        'environment variables behind all of them for the S3 asset store, or none for local development.',
    )
  }
  return { adapter: 's3', bucket, region, ...(uploadUrl ? { uploadUrl } : {}) }
}
