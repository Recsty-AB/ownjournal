/**
 * Unsaved journal writing from an earlier session (app closed or killed while
 * the editor was open) reopens in the editor.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Timeline } from '../Timeline';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { JournalEntryData } from '../JournalEntry';
import type { EditorDraft } from '@/services/editorDraftStore';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../TitleSuggestion', () => ({ TitleSuggestion: () => null }));
vi.mock('../TagSuggestion', () => ({ TagSuggestion: () => null }));
const store = vi.hoisted(() => {
  const drafts = new Map<string, EditorDraft>();
  const slot = (kind: string, id: string | null) => `${kind}:${id ?? 'new'}`;
  return {
    put: (draft: EditorDraft) => drafts.set(slot(draft.kind, draft.entryId), draft),
    clear: () => drafts.clear(),
    saveEditorDraft: vi.fn(async (..._args: unknown[]) => true),
    deleteEditorDraft: vi.fn(async (..._args: unknown[]) => {}),
    loadEditorDrafts: vi.fn(async (kind: string): Promise<EditorDraft[] | null> =>
      [...drafts.values()].filter((d) => d.kind === kind).sort((a, b) => b.savedAt - a.savedAt)),
    loadEditorDraft: vi.fn(async (kind: string, id: string | null): Promise<EditorDraft | null | 'locked'> =>
      drafts.get(slot(kind, id)) ?? null),
  };
});
vi.mock('@/services/editorDraftStore', () => store);
import { editableSignature } from '@/utils/editableContent';

const entry: JournalEntryData = {
  id: 'e1',
  date: new Date('2026-12-01T09:00:00Z'),
  title: 'Monday',
  body: 'First thoughts.',
  tags: [],
  mood: 'good',
  images: [],
  createdAt: new Date('2026-12-01T09:00:00Z'),
  updatedAt: new Date('2026-12-01T09:00:00Z'),
};

const VERSION = entry.updatedAt.getTime();
const journalDraft = (entryId: string | null, body: string, savedAt = 1): EditorDraft => ({
  kind: 'journal', entryId, baseVersion: entryId ? VERSION : null, baseSignature: entryId ? editableSignature(entry) : null, savedAt,
  content: { title: entryId ? 'Monday' : '', body, tags: [] },
});

const timeline = (entries: JournalEntryData[], onEditingChange = vi.fn(), draftsReady = true) => (
  <TooltipProvider>
    <Timeline entries={entries} onSaveEntry={vi.fn()} onDeleteEntry={vi.fn()} onEditingChange={onEditingChange} draftsReady={draftsReady} />
  </TooltipProvider>
);
const renderTimeline = (entries: JournalEntryData[], onEditingChange = vi.fn()) => render(timeline(entries, onEditingChange));

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as Element['scrollTo'];
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
});

describe('Timeline restoring drafts', () => {
  it('reopens a new entry that was never saved', async () => {
    store.put(journalDraft(null, 'Written before the app closed'));
    const onEditingChange = vi.fn();
    renderTimeline([entry], onEditingChange);

    await waitFor(() => expect(screen.getByDisplayValue('Written before the app closed')).toBeInTheDocument());
    expect(onEditingChange).toHaveBeenCalledWith(true);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.draftRestored' }));
  });

  it('reopens an existing entry with its unsaved edit', async () => {
    store.put(journalDraft('e1', 'First thoughts, edited'));
    renderTimeline([entry]);

    await waitFor(() => expect(screen.getByDisplayValue('First thoughts, edited')).toBeInTheDocument());
  });

  it('opens nothing when there is no draft', async () => {
    renderTimeline([entry]);

    await waitFor(() => expect(store.loadEditorDrafts).toHaveBeenCalled());
    expect(screen.queryByPlaceholderText('journalEntry.startWriting')).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('reopens nothing on the startup snapshot, only once the full entries are loaded', async () => {
    store.put(journalDraft('e1', 'First thoughts, edited'));
    const snapshotEntry = { ...entry, body: '' };
    const { rerender } = render(timeline([snapshotEntry], vi.fn(), false));
    await new Promise((r) => setTimeout(r, 50));
    expect(store.loadEditorDrafts).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue('First thoughts, edited')).not.toBeInTheDocument();

    rerender(timeline([entry], vi.fn(), true));
    await waitFor(() => expect(screen.getByDisplayValue('First thoughts, edited')).toBeInTheDocument());
  });

  it('keeps a second draft waiting and offers it when its editor opens', async () => {
    store.put(journalDraft('e1', 'First thoughts, edited', 2));
    store.put(journalDraft(null, 'A new entry, never saved', 1));
    renderTimeline([entry]);
    await waitFor(() => expect(screen.getByDisplayValue('First thoughts, edited')).toBeInTheDocument());
    expect(screen.queryByDisplayValue('A new entry, never saved')).not.toBeInTheDocument();

    // Done with the first one, the user starts a new entry: the waiting draft is in it.
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'editor.discard' }));
    fireEvent.click(screen.getAllByRole('button', { name: /journal.newEntry|timeline.newEntry/ })[0]);

    await waitFor(() => expect(screen.getByDisplayValue('A new entry, never saved')).toBeInTheDocument());
    expect(store.deleteEditorDraft).not.toHaveBeenCalledWith('journal', null);
  });
});
