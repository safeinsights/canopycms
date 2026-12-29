import { describe, expect, it } from 'vitest'
import { mediaSchema, s3MediaFromEnv } from '../../index'

const all = { bucket: 'b', region: 'us-east-1', uploadUrl: 'https://uploads.example.com/' }

describe('s3MediaFromEnv', () => {
  it('is a valid S3 store when every value is set', () => {
    const media = s3MediaFromEnv(all)
    expect(media).toEqual({ adapter: 's3', ...all })
    expect(mediaSchema.parse(media)).toEqual(media)
  })

  it('does not require an uploadUrl that was never passed', () => {
    const media = s3MediaFromEnv({ bucket: 'b', region: 'us-east-1' })
    expect(media).toEqual({ adapter: 's3', bucket: 'b', region: 'us-east-1' })
    expect(mediaSchema.parse(media)).toEqual(media)
  })

  it.each([undefined, ''])('is undefined when every value is %j', (unset) => {
    expect(s3MediaFromEnv({ bucket: unset, region: unset, uploadUrl: unset })).toBeUndefined()
    expect(s3MediaFromEnv({ bucket: unset, region: unset })).toBeUndefined()
  })

  it.each([
    [{ ...all, uploadUrl: undefined }, 'got bucket, region but not uploadUrl.'],
    [{ ...all, bucket: '' }, 'got region, uploadUrl but not bucket.'],
    [{ ...all, bucket: undefined, region: undefined }, 'got uploadUrl but not bucket, region.'],
    [{ bucket: 'b', region: undefined }, 'got bucket but not region.'],
  ])('throws on a partial set, naming what is missing: %o', (values, message) => {
    expect(() => s3MediaFromEnv(values)).toThrow(message)
  })
})
