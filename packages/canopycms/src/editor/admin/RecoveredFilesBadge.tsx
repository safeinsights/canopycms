'use client'

import { Badge, Button, Code, CopyButton, Popover, Stack, Text } from '@mantine/core'

import type { RecoveredCopy } from '../../recovered-copies'
import { escapeForLog } from '../../utils/escape-text'
import { absoluteTime, formatRelativeTime } from '../relative-time'

/** The most paths shown in one group; the copy's commit message has them all. */
const MAX_SHOWN = 20

const groupsOf = ({ changed, deleted, unclear }: RecoveredCopy) =>
  [
    { label: 'Saved changes, no longer in the branch', paths: changed },
    { label: 'Deletions that were undone', paths: deleted },
    { label: 'Missing, now back (deleted by someone or by the sync)', paths: unclear },
  ].filter(({ paths }) => paths.length > 0)

/** Keeps Escape from the modal around it, which would close too. */
const KEEP_ESCAPE = { 'data-mantine-stop-propagation': true }

/** The files an interrupted sync's recovery took out of a branch or put back, for an admin to check. */
export function RecoveredFilesBadge({
  dirName,
  copies,
}: {
  dirName: string
  copies: readonly RecoveredCopy[]
}) {
  const paths = copies.flatMap((copy) => groupsOf(copy).flatMap((group) => group.paths))
  const count = new Set(paths).size
  return (
    <Popover width={480} withArrow withinPortal trapFocus returnFocus>
      <Popover.Target>
        <Badge
          component="button"
          type="button"
          color="orange"
          variant="light"
          miw="max-content"
          style={{ cursor: 'pointer' }}
          data-testid={`recovered-files-${dirName}`}
        >
          {count} {count === 1 ? 'file' : 'files'} to check
        </Badge>
      </Popover.Target>
      <Popover.Dropdown maw="calc(100vw - 16px)" {...KEEP_ESCAPE}>
        <Stack
          gap="sm"
          mah={420}
          style={{ overflowY: 'auto' }}
          tabIndex={0}
          role="region"
          aria-label="Files to check"
          {...KEEP_ESCAPE}
        >
          <Text size="sm">
            A sync of this branch was interrupted, so the branch went back to its last committed
            version. Changes saved to these files around that time may no longer be in the editor,
            and deleted ones are back, or will be with the next sync. The editors were not told.
          </Text>
          <Text size="sm">
            A copy of every file was kept. To read one, give a developer its reference: “Files to
            check” in the AWS deployment guide has the steps. Then make the change again in the
            editor. A file may also be listed because the sync stopped while writing it.
          </Text>
          <Text size="sm">This warning stays until a developer removes the copy.</Text>
          {[...copies].reverse().map((copy) => (
            <CopyDetail key={copy.ref} copy={copy} />
          ))}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  )
}

function CopyDetail({ copy }: { copy: RecoveredCopy }) {
  return (
    <Stack gap={4}>
      <Text size="sm" fw={600}>
        Copy kept {formatRelativeTime(copy.at)}, {absoluteTime(copy.at)}
      </Text>
      <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
        {copy.ref}
      </Code>
      <CopyButton value={copy.ref}>
        {({ copied, copy: copyRef }) => (
          <Button
            size="compact-xs"
            variant="light"
            w="fit-content"
            onClick={copyRef}
            {...KEEP_ESCAPE}
          >
            {copied ? 'Copied' : 'Copy reference'}
          </Button>
        )}
      </CopyButton>
      {groupsOf(copy).map(({ label, paths }) => (
        <div key={label}>
          <Text size="xs" c="dimmed">
            {label} ({paths.length})
          </Text>
          <ul aria-label={label} style={{ margin: 0, paddingInlineStart: 18 }}>
            {paths.slice(0, MAX_SHOWN).map((file) => (
              <Text key={file} component="li" size="xs" style={{ wordBreak: 'break-all' }}>
                {escapeForLog(file)}
              </Text>
            ))}
          </ul>
          {paths.length > MAX_SHOWN && (
            <Text size="xs">
              and {paths.length - MAX_SHOWN} more, listed in the copy’s commit message
            </Text>
          )}
        </div>
      ))}
    </Stack>
  )
}
