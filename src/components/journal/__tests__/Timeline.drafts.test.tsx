/**
 * Unsaved journal writing from an earlier session (app closed or killed while
 * the editor was open) reopens in the editor.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { Timeline } from '../Timeline';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { JournalEntryData } from '../JournalEntry';
import type { EditorDraft } from '@/services/editorDraftStore';

const toast = vi.fn();
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../TitleSuggestion', () => ({ TitleSuggestion: () => null }));
vi.mock('../TagSuggestion', () => ({ TagSuggestion: () => null }));
const store = vi.hoisted(() => ({
  saveEditorDraft: vi.fn(async () => true),
  deleteEditorDraft: vi.fn(async () => {}),
  loadEditorDrafts: vi.fn(async (): Promise<EditorDraft[] | null> => []),
}));
vi.mock('@/services/editorDraftStore', () => store);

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

const renderTimeline = (entries: JournalEntryData[], onEditingChange = vi.fn()) =>
  render(
    <TooltipProvider>
      <Timeline entries={entries} onSaveEntry={vi.fn()} onDeleteEntry={vi.fn()} onEditingChange={onEditingChange} />
    </TooltipProvider>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as Element['scrollTo'];
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
});

describe('Timeline restoring drafts', () => {
  it('reopens a new entry that was never saved', async () => {
    store.loadEditorDrafts.mockResolvedValue([
      { kind: 'journal', entryId: null, content: { title: '', body: 'Written before the app closed', tags: [] }, savedAt: 1 },
    ]);
    const onEditingChange = vi.fn();
    renderTimeline([entry], onEditingChange);

    await waitFor(() => expect(screen.getByDisplayValue('Written before the app closed')).toBeInTheDocument());
    expect(onEditingChange).toHaveBeenCalledWith(true);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.draftRestored' }));
  });

  it('reopens an existing entry with its unsaved edit', async () => {
    store.loadEditorDrafts.mockResolvedValue([
      { kind: 'journal', entryId: 'e1', content: { title: 'Monday', body: 'First thoughts, edited', tags: [] }, savedAt: 1 },
    ]);
    renderTimeline([entry]);

    await waitFor(() => expect(screen.getByDisplayValue('First thoughts, edited')).toBeInTheDocument());
  });

  it('opens nothing when there is no draft', async () => {
    store.loadEditorDrafts.mockResolvedValue([]);
    renderTimeline([entry]);

    await waitFor(() => expect(store.loadEditorDrafts).toHaveBeenCalled());
    expect(screen.queryByPlaceholderText('journalEntry.startWriting')).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });
});
