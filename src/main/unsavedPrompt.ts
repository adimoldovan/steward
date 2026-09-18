import type { MessageBoxOptions } from 'electron'
import type { DirtyDocument, SaveDocumentsResult, SaveFailure } from '../shared/unsavedChanges.ts'

/** Shows a message box and resolves to the index of the button picked. Injected, so no test opens a dialog. */
export type Ask = (options: MessageBoxOptions) => Promise<number>

export type UnsavedChoice = 'saveAll' | 'discard' | 'cancel'

/** The destructive action the prompt names in its plural title. */
export type UnsavedAction = 'quitting' | 'closing' | 'deleting'

export const QUIT_CONSEQUENCE = 'Quitting was cancelled so your changes aren’t lost.'
export const CLOSE_CONSEQUENCE = 'Closing the window was cancelled so your changes aren’t lost.'
export const DELETE_CONSEQUENCE = 'Deleting was cancelled so your changes aren’t lost.'

/**
 * `SaveChangesGuard.confirmDiscarding`: whether the action may proceed. Nothing dirty proceeds
 * without asking. A failure is reported even when a later conflict was cancelled.
 */
export async function confirmDiscarding(deps: {
  readonly dirtyDocuments: readonly DirtyDocument[]
  present(documents: readonly DirtyDocument[]): Promise<UnsavedChoice>
  saveAll(documents: readonly DirtyDocument[]): Promise<SaveDocumentsResult>
  onSaveFailure(failures: readonly SaveFailure[]): Promise<void>
}): Promise<boolean> {
  if (deps.dirtyDocuments.length === 0) return true
  const choice = await deps.present(deps.dirtyDocuments)
  if (choice !== 'saveAll') return choice === 'discard'
  const result = await deps.saveAll(deps.dirtyDocuments)
  if (result.failed.length > 0) await deps.onSaveFailure(result.failed)
  return !result.cancelled && result.failed.length === 0
}

export function messageText(documents: readonly DirtyDocument[], action: UnsavedAction): string {
  if (documents.length === 1) return `Do you want to save the changes you made to ${documents[0]!.name}?`
  return `You have unsaved changes in ${documents.length} files. Do you want to save them before ${action}?`
}

export function saveButtonTitle(documents: readonly DirtyDocument[]): string {
  return documents.length === 1 ? 'Save' : 'Save All'
}

/** Save is the default and Return; Cancel is Escape; Don’t Save is last. */
export async function presentUnsaved(
  ask: Ask,
  documents: readonly DirtyDocument[],
  action: UnsavedAction,
): Promise<UnsavedChoice> {
  const response = await ask({
    type: 'warning',
    message: messageText(documents, action),
    detail:
      action === 'deleting'
        ? 'Deleting the workspace will discard your changes if you don’t save them.'
        : 'Your changes will be lost if you don’t save them.',
    buttons: [saveButtonTitle(documents), 'Cancel', 'Don’t Save'],
    defaultId: 0,
    cancelId: 1,
  })
  if (response === 0) return 'saveAll'
  return response === 2 ? 'discard' : 'cancel'
}

export async function reportSaveFailures(ask: Ask, failures: readonly SaveFailure[], consequence: string): Promise<void> {
  if (failures.length === 0) return
  await ask({
    type: 'warning',
    message: saveFailureMessageText(failures),
    detail: saveFailureInformativeText(failures, consequence),
    buttons: ['OK'],
  })
}

export function saveFailureMessageText(failures: readonly SaveFailure[]): string {
  const first = failures[0]
  if (first === undefined) return ''
  return failures.length === 1 ? `Couldn’t save “${first.name}”.` : `Couldn’t save ${failures.length} files.`
}

/**
 * Steward leads a multi-file report with the recovery suggestion the failures share. A Node write
 * error has no suggestion, so the shared lead here is a reason every failure has word for word.
 */
export function saveFailureInformativeText(failures: readonly SaveFailure[], consequence: string): string {
  const first = failures[0]
  if (first === undefined) return ''
  const names = failures.map((failure) => failure.name).join(', ')
  if (failures.length === 1) return `${terminated(first.reason)} ${consequence} ${names} still has unsaved edits.`
  const shared = failures.every((failure) => failure.reason === first.reason) && first.reason !== ''
  const lead = shared ? `${terminated(first.reason)} ` : ''
  return `${lead}${consequence} These files still have unsaved edits: ${names}.`
}

const CLOSING_PUNCTUATION = new Set([')', ']', '”', '"', '’', "'"])
const SENTENCE_TERMINATORS = new Set(['.', '!', '?', '…', '。', '！', '？', '।', '۔', '؟'])

/** `SaveFailure.terminated`: a period unless the text already ends a sentence, looking past a closing bracket or quote. */
function terminated(text: string): string {
  const last = text.at(-1)
  if (last === undefined) return text
  const significant = CLOSING_PUNCTUATION.has(last) ? text.at(-2) : last
  if (significant === undefined || SENTENCE_TERMINATORS.has(significant)) return text
  return `${text}.`
}
