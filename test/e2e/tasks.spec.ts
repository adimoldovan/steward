import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { launchApp } from './launchApp.ts'

const { STEWARD_CONFIG_DIR: _config, STEWARD_TASKS_DIR: _tasks, ...TOOL_ENV } = process.env

test('a task added on the Tasks page is read by the steward tool and starts a worktree', async () => {
  const { window, configDir, close } = await launchApp()
  try {
    const page = window.getByRole('region', { name: 'Tasks', exact: true })
    const tasksButton = window.getByRole('navigation').getByRole('button', { name: 'Tasks', exact: true })
    await tasksButton.click()
    await expect(page).toBeVisible()
    await expect(tasksButton).toHaveAttribute('aria-current', 'true')
    await expect(window.getByRole('region', { name: 'Home' })).toBeHidden()
    await expect(page).toContainText('No tasks.')

    await page.getByLabel('Workspace', { exact: true }).selectOption({ label: 'scratch' })
    await page.getByLabel('Name', { exact: true }).fill('Fix the row')
    await page.getByLabel('Description', { exact: true }).fill('It is wrong.')
    await page.getByRole('button', { name: 'Add Task' }).click()
    const row = page.getByTestId('task-1')
    await expect(row).toContainText('s-1 Fix the row')
    await expect(row).toContainText('scratch')

    // A click opens the task on the right, and an edit there saves by itself.
    await row.click()
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('s-1')
    await expect(page.getByRole('button', { name: 'Add Task' })).toBeHidden()
    await page.getByLabel('Name', { exact: true }).fill('Fix the row now')
    await expect(page.getByRole('status')).toBeVisible()
    await expect(row).toContainText('s-1 Fix the row now')

    // The installed tool finds the database from its own path, with no help from the environment.
    const steward = (...args: string[]): string => execFileSync('node', [join(configDir, 'bin', 'steward'), ...args], { encoding: 'utf8', env: TOOL_ENV })
    expect(steward('task', 'show', 's-1')).toBe('s-1  [todo]  Fix the row now\nProject: scratch\n\nIt is wrong.\n')

    // A write by the tool shows after the window gets focus again.
    steward('task', 'update', '1', '--status', 'in-progress')
    // Synthetic: Playwright emulates focus, so the window never sees a real focus event.
    await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
    await expect(page.getByLabel('Status', { exact: true })).toHaveValue('in-progress')
    await expect(page.getByRole('group', { name: 'In progress' }).getByTestId('task-1')).toBeVisible()

    await row.click({ button: 'right' })
    await window.getByRole('menuitem', { name: 'Implement in New Worktree' }).click()
    const worktree = window.locator('[data-kind="worktree"]', { hasText: 'task-s-1' })
    await expect(worktree).toBeVisible()

    // Work that starts from a todo task moves it to in progress.
    await page.getByRole('button', { name: 'New Task' }).click()
    await page.getByLabel('Name', { exact: true }).fill('Second')
    await page.getByRole('button', { name: 'Add Task' }).click()
    const second = page.getByTestId('task-2')
    await expect(page.getByRole('group', { name: 'To do' }).getByTestId('task-2')).toBeVisible()
    await second.click({ button: 'right' })
    await window.getByRole('menuitem', { name: 'Open in New Worktree in Background' }).click()
    await expect(page.getByRole('group', { name: 'In progress' }).getByTestId('task-2')).toBeVisible()
  } finally {
    await close()
  }
})
