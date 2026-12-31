import { Alert, Text } from '@mantine/core'
import { IconAlertTriangle } from '@tabler/icons-react'

/** Says why an entry's page and preview do not show, until a save brings its references under the limit. */
export function ReferenceLimitNotice({ readOnly }: { readOnly: boolean }) {
  return (
    <Alert
      role="status"
      icon={<IconAlertTriangle size={16} />}
      color="yellow"
      variant="light"
      data-testid="reference-limit-notice"
    >
      <Text size="sm">
        The references in this entry bring in more content than its page can load, so it can’t be
        previewed.{!readOnly && ' Remove some of them, then save.'}
      </Text>
    </Alert>
  )
}
