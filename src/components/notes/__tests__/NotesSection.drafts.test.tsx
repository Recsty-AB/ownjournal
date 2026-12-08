/**
 * Note edits are never silently lost: leaving saves them, Android back while
 * writing a note is handled by the editor (it no longer exits the app), and
 * unsaved notes from an earlier session reopen.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NotesSection } from '../NotesSection';
import type { JournalEntryData } from '@/components/journal/JournalEntry';
import type { EditorDraft } from '@/services/editorDraftStore';

const toast = vi.fn();
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
const store = vi.hoisted(() => ({
  saveEditorDraft: vi.fn(async () => true),
  deleteEditorDraft: vi.fn(async () => {}),
  loadEditorDrafts: vi.fn(async (): Promise<EditorDraft[] | null> => []),
}));
vi.mock('@/services/editorDraftStore', () => store);

const makeNote = (overrides: Partial<JournalEntryData> = {}): JournalEntryData => ({
  id: 'n1',
  date: new Date('2026-01-01'),
  title: 'Groceries',
  body: 'Milk',
  tags: [],
  mood: 'okay',
  images: [],
  activities: [],
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-02'),
  type: 'note',
  ...overrides,
});

const back = () => act(() => {
  window.dispatchEvent(new CustomEvent('app:back'));
});

beforeEach(() => {
  vi.clearAllMocks();
  store.loadEditorDrafts.mockResolvedValue([]);
});

describe('NotesSection leaving the editor', () => {
  it('reports editing so Back reaches the editor, and saves an edited note on Back', async () => {
    const onSaveNote = vi.fn(async () => true);
    const onEditingChange = vi.fn();
    render(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} onEditingChange={onEditingChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));
    expect(onEditingChange).toHaveBeenLastCalledWith(true);

    fireEvent.change(screen.getByPlaceholderText('notes.startWriting'), { target: { value: 'Milk, eggs' } });
    back();

    expect(onSaveNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'n1', body: 'Milk, eggs' }));
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(store.deleteEditorDraft).toHaveBeenCalledWith('note', 'n1', expect.any(Number)));
  });

  it('creates nothing from an untouched new note', () => {
    const onSaveNote = vi.fn();
    const onEditingChange = vi.fn();
    render(<NotesSection notes={[]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} onEditingChange={onEditingChange} />);

    fireEvent.click(screen.getAllByRole('button', { name: /notes.newNote/ })[0]);
    expect(onEditingChange).toHaveBeenLastCalledWith(true);
    back();

    expect(onSaveNote).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText('notes.startWriting')).not.toBeInTheDocument();
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
  });

  it('asks before Cancel discards a typed note', () => {
    render(<NotesSection notes={[]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: /notes.newNote/ })[0]);
    fireEvent.change(screen.getByPlaceholderText('notes.startWriting'), { target: { value: 'Call Sam' } });

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'editor.discard' }));

    expect(screen.queryByPlaceholderText('notes.startWriting')).not.toBeInTheDocument();
    expect(store.deleteEditorDraft).toHaveBeenCalledWith('note', null);
  });
});

describe('NotesSection restoring drafts', () => {
  it('reopens unsaved notes from an earlier session', async () => {
    store.loadEditorDrafts.mockResolvedValue([
      { kind: 'note', entryId: null, content: { title: '', body: 'New, never saved', tags: [] }, savedAt: 2 },
      { kind: 'note', entryId: 'n1', content: { title: 'Groceries', body: 'Milk, bread', tags: [] }, savedAt: 1 },
    ]);
    const onEditingChange = vi.fn();
    render(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} onEditingChange={onEditingChange} />);

    await waitFor(() => expect(screen.getByDisplayValue('New, never saved')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Milk, bread')).toBeInTheDocument();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.draftRestored' }));
    expect(onEditingChange).toHaveBeenLastCalledWith(true);
  });

  it('waits until the journal is unlocked to read drafts', async () => {
    store.loadEditorDrafts.mockResolvedValue(null);
    const { rerender } = render(<NotesSection notes={[]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} />);
    await waitFor(() => expect(store.loadEditorDrafts).toHaveBeenCalledTimes(1));

    store.loadEditorDrafts.mockResolvedValue([
      { kind: 'note', entryId: 'n1', content: { title: 'Groceries', body: 'Milk, bread', tags: [] }, savedAt: 1 },
    ]);
    rerender(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} />);

    await waitFor(() => expect(screen.getByDisplayValue('Milk, bread')).toBeInTheDocument());
  });
});
