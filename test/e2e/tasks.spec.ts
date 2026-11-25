import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { GIT_WORKSPACE_ID, launchApp } from './launchApp.ts'

const { STEWARD_CONFIG_DIR: _config, STEWARD_TASKS_DIR: _tasks, ...TOOL_ENV } = process.env

test('a task added on the Tasks page is read by the steward tool and starts a worktree', async () => {
  const { window, configDir, close } = await launchApp()
  try {
    const page = window.locator('.tasks-page')
    const tasksButton = window.locator('.sidebar-nav [title="Tasks"]')
    await tasksButton.click()
    await expect(page).toBeVisible()
    await expect(tasksButton).toHaveAttribute('aria-current', 'true')
    await expect(window.locator('.home-view')).toBeHidden()
    await expect(page).toContainText('No tasks.')

    await page.locator('select[aria-label="Project"]').selectOption({ label: 'scratch' })
    await page.locator('input[aria-label="Name"]').fill('Fix the row')
    await page.locator('textarea[aria-label="Description"]').fill('It is wrong.')
    await page.locator('button[type="submit"]').click()
    const row = page.locator('[data-testid="task-1"]')
    await expect(row).toContainText('s-1 Fix the row')
    await expect(row).toContainText('scratch')

    // A click opens the task on the right, and an edit there saves by itself.
    await row.click()
    await expect(page.locator('.tasks-detail__heading')).toHaveText('s-1')
    await expect(page.locator('button[type="submit"]')).toBeHidden()
    await page.locator('input[aria-label="Name"]').fill('Fix the row now')
    await expect(page.locator('.tasks-detail__saved')).toBeVisible()
    await expect(row).toContainText('s-1 Fix the row now')

    // The installed tool finds the database from its own path, with no help from the environment.
    const steward = (...args: string[]): string => execFileSync('node', [join(configDir, 'bin', 'steward'), ...args], { encoding: 'utf8', env: TOOL_ENV })
    expect(steward('task', 'show', 's-1')).toBe('s-1  [todo]  Fix the row now\nProject: scratch\n\nIt is wrong.\n')

    // A write by the tool shows after the window gets focus again.
    steward('task', 'update', '1', '--status', 'in-progress')
    await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
    await expect(row.locator('select')).toHaveValue('in-progress')

    await row.click({ button: 'right' })
    await window.locator('.file-tree-menu__item', { hasText: 'Implement in New Worktree' }).click()
    const worktree = window.locator('.sidebar-row', { hasText: 'task-s-1' })
    await expect(worktree).toBeVisible()

    // Work that starts from a todo task moves it to in progress.
    await page.locator('.tasks-page__header button', { hasText: 'New Task' }).click()
    await page.locator('input[aria-label="Name"]').fill('Second')
    await page.locator('button[type="submit"]').click()
    const second = page.locator('[data-testid="task-2"]')
    await expect(second.locator('select')).toHaveValue('todo')
    await second.click({ button: 'right' })
    await window.locator('.file-tree-menu__item', { hasText: 'Open in New Worktree in Background' }).click()
    await expect(second.locator('select')).toHaveValue('in-progress')
  } finally {
    await close()
  }
})

test('the Tasks Folder setting moves the database and the tool to a shared folder', async () => {
  const { window, configDir, workspaces, close } = await launchApp()
  try {
    const shared = join(configDir, 'shared', 'steward')
    await window.locator('.sidebar-footer [aria-label="Settings"]').click()
    await window.locator('.file-tree-menu__item', { hasText: 'Steward Settings…' }).click()
    const folder = window.locator('.app-settings input[aria-label="Tasks Folder"]')
    await expect(folder).toBeEnabled()
    await folder.fill(shared)
    await folder.press('Enter')
    const tool = join(shared, 'bin', 'steward')
    await expect.poll(() => existsSync(tool)).toBe(true)
    await expect(window.locator('.app-settings')).not.toContainText('Steward cannot use this folder')

    // No --project: the tool takes it from the folder, with the project list the app put in the database.
    const cwd = workspaces.find((workspace) => workspace.id === GIT_WORKSPACE_ID)!.path
    const added = execFileSync('node', [tool, 'task', 'add', '--name', 'From an agent'], { encoding: 'utf8', env: TOOL_ENV, cwd })
    expect(added).toBe('s-1  [todo]  From an agent\nProject: scratch\n')
    const inOldFolder = execFileSync('node', [join(configDir, 'bin', 'steward'), 'task', 'list'], { encoding: 'utf8', env: TOOL_ENV })
    expect(inOldFolder.trim(), 'the task is not in the old folder').toBe('')

    await window.locator('.sidebar-nav [title="Tasks"]').click()
    await expect(window.locator('[data-testid="task-1"]')).toContainText('s-1 From an agent')
  } finally {
    await close()
  }
})
