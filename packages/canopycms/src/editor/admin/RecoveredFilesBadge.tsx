'use client'

import { Badge, Code, Popover, Stack, Text } from '@mantine/core'

import type { RecoveredCopy } from '../../recovered-copies'
import { absoluteTime } from '../relative-time'

/** The most paths shown for one copy; its commit message has them all. */
const MAX_SHOWN = 20

const groupsOf = ({ changed, deleted, unclear }: RecoveredCopy) =>
  [
    { label: 'Changed', paths: changed },
    { label: 'Deleted, and put back', paths: deleted },
    { label: 'Deleted by the sync or by someone, and put back', paths: unclear },
  ].filter(({ paths }) => paths.length > 0)

const countOf = (copy: RecoveredCopy) =>
  groupsOf(copy).reduce((sum, { paths }) => sum + paths.length, 0)

/** The files an interrupted sync's recovery took out of a branch or put back, for an admin to check. */
export function RecoveredFilesBadge({
  dirName,
  copies,
}: {
  dirName: string
  copies: readonly RecoveredCopy[]
}) {
  const count = copies.reduce((sum, copy) => sum + countOf(copy), 0)
  return (
    <Popover width={480} withArrow withinPortal trapFocus>
      <Popover.Target>
        <Badge
          component="button"
          type="button"
          color="orange"
          variant="light"
          style={{ cursor: 'pointer' }}
          data-testid={`recovered-files-${dirName}`}
        >
          {count} {count === 1 ? 'file' : 'files'} to check
        </Badge>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap="sm" mah={420} style={{ overflowY: 'auto' }} tabIndex={0}>
          <Text size="sm">
            A sync of this branch was interrupted, and the branch was put back as it was. These
            files did not match any version the sync had, so someone may have saved them meanwhile.
            A file the sync was cut off in is listed too. The deployment guide says how to get one
            back.
          </Text>
          {copies.map((copy) => (
            <CopyDetail key={copy.ref} copy={copy} />
          ))}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  )
}

function CopyDetail({ copy }: { copy: RecoveredCopy }) {
  const groups = groupsOf(copy)
  const more = countOf(copy) - MAX_SHOWN
  return (
    <Stack gap={4}>
      <Text size="sm" fw={600}>
        {absoluteTime(copy.at)}
      </Text>
      <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
        {copy.ref}
      </Code>
      {groups.map(({ label, paths }, i) => {
        const before = groups.slice(0, i).reduce((sum, group) => sum + group.paths.length, 0)
        const shown = paths.slice(0, Math.max(MAX_SHOWN - before, 0))
        return shown.length === 0 ? null : (
          <div key={label}>
            <Text size="xs" c="dimmed">
              {label}
            </Text>
            {shown.map((file) => (
              <Text key={file} size="xs" style={{ wordBreak: 'break-all' }}>
                {file}
              </Text>
            ))}
          </div>
        )
      })}
      {more > 0 && <Text size="xs">and {more} more</Text>}
      {copy.matched > 0 && (
        <Text size="xs" c="dimmed">
          {copy.matched} other {copy.matched === 1 ? 'file' : 'files'} matched a version the sync
          had
        </Text>
      )}
    </Stack>
  )
}
