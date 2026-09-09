import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

test('the sidebar renders fixture order and nesting, hides archived rows, and responds to clicks and ⌃⌘]', async () => {
  const fixtureDir = join(here, 'fixtures')
  const configDir = mkdtempSync(join(tmpdir(), 'stewardx-e2e-'))

  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      STEWARDX_STEWARD_CONFIG_DIR: fixtureDir,
      STEWARDX_CONFIG_DIR: configDir,
    },
  })
  const window = await app.firstWindow()

  try {
    const rows = window.locator('.sidebar-row')
    await expect(rows).toHaveCount(9)

    const rowInfo = await rows.evaluateAll((elements) =>
      elements.map((element) => ({
        className: element.className,
        text: element.textContent?.trim() ?? '',
      })),
    )

    expect(rowInfo.map((row) => row.className)).toEqual([
      'sidebar-row sidebar-row--group',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--worktree',
      'sidebar-row sidebar-row--worktree',
      'sidebar-row sidebar-row--group',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--workspace',
    ])

    expect(rowInfo.map((row) => row.text)).toEqual([
      'Alpha (2)',
      'frontend~/dev/acme/frontend',
      'docs-site~/dev/acme/docs-site',
      'wt-fix-nav',
      'wt-redesign',
      'Beta (2)',
      'billing-api~/dev/acme/billing-api',
      'billing-worker~/dev/acme/billing-worker',
      'scratch~/dev/scratch',
    ])

    await expect(window.locator('.sidebar')).not.toContainText('old-experiment')
    await expect(window.locator('.sidebar')).not.toContainText('wt-old-experiment')

    const detail = window.locator('.detail-pane')
    await expect(detail).toHaveText('')

    const frontendRow = window.locator('.sidebar-row--workspace').first()
    await frontendRow.click()
    await expect(detail).toHaveText('frontend')
    await expect(frontendRow).toHaveClass(/sidebar-row--selected/)

    const selectedColor = await frontendRow
      .locator('.sidebar-name')
      .evaluate((element) => getComputedStyle(element).color)
    expect(selectedColor).toBe('rgb(255, 255, 255)')

    await window.evaluate(() => {
      globalThis.dispatchEvent(
        new KeyboardEvent('keydown', { key: ']', ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }),
      )
    })
    await expect(detail).toHaveText('docs-site')
  } finally {
    await app.close()
    rmSync(configDir, { recursive: true, force: true })
  }
})
