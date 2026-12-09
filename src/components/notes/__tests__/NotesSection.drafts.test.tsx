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
import { editableSignature } from '@/utils/editableContent';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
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
const VERSION = new Date('2026-01-02').getTime();
const noteDraft = (entryId: string | null, body: string, savedAt = 1, baseVersion: number | null = entryId ? VERSION : null): EditorDraft => ({
  kind: 'note', entryId, baseVersion, baseSignature: entryId ? editableSignature(makeNote()) : null, savedAt,
  content: { title: entryId ? 'Groceries' : '', body, tags: [] },
});
const draftWritten = (body: string) =>
  waitFor(() =>
    expect(store.saveEditorDraft.mock.calls.some((c) => c[0] === 'note' && (c[3] as { body?: string })?.body === body)).toBe(true),
  { timeout: 3000 });

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
});

describe('NotesSection leaving the editor', () => {
  it('reports editing so Back reaches the editor, and saves an edited note on Back', async () => {
    const onSaveNote = vi.fn(async () => true);
    const onEditingChange = vi.fn();
    render(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} onEditingChange={onEditingChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));
    expect(onEditingChange).toHaveBeenLastCalledWith(true);

    fireEvent.change(screen.getByPlaceholderText('notes.startWriting'), { target: { value: 'Milk, eggs' } });
    await draftWritten('Milk, eggs');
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

  it('asks before Cancel discards a typed note', async () => {
    render(<NotesSection notes={[]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: /notes.newNote/ })[0]);
    fireEvent.change(screen.getByPlaceholderText('notes.startWriting'), { target: { value: 'Call Sam' } });
    await draftWritten('Call Sam');

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'editor.discard' }));

    expect(screen.queryByPlaceholderText('notes.startWriting')).not.toBeInTheDocument();
    expect(store.deleteEditorDraft).toHaveBeenCalledWith('note', null);
  });

  it('Android back closes the Discard dialog and keeps the note open, without saving', async () => {
    const onSaveNote = vi.fn();
    render(<NotesSection notes={[]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: /notes.newNote/ })[0]);
    fireEvent.change(screen.getByPlaceholderText('notes.startWriting'), { target: { value: 'Call Sam' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));

    back();

    expect(onSaveNote).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('editor.discardTitle')).not.toBeInTheDocument());
    expect(screen.getByPlaceholderText('notes.startWriting')).toHaveValue('Call Sam');
  });

  it('never saves an untouched note editor over a newer synced version', async () => {
    const onSaveNote = vi.fn();
    const { rerender } = render(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));

    rerender(<NotesSection notes={[makeNote({ body: 'Milk, oat milk', updatedAt: new Date('2026-01-03') })]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    expect(screen.getByPlaceholderText('notes.startWriting')).toHaveValue('Milk, oat milk');
    back();

    expect(onSaveNote).not.toHaveBeenCalled();
  });

  it('saves a note edit begun on an older version as a separate note', async () => {
    const onSaveNote = vi.fn(async (_note: object) => true);
    const { rerender } = render(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));
    fireEvent.change(screen.getByPlaceholderText('notes.startWriting'), { target: { value: 'Milk, eggs' } });

    rerender(<NotesSection notes={[makeNote({ body: 'Milk, oat milk', updatedAt: new Date('2026-01-03') })]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    back();

    expect(onSaveNote).toHaveBeenCalledWith(expect.objectContaining({ body: 'Milk, eggs' }));
    expect(onSaveNote.mock.calls[0][0]).not.toHaveProperty('id');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.savedAsCopy' })));
  });

  it('saves a note edit over a newer version whose writing is unchanged', async () => {
    const onSaveNote = vi.fn(async (_note: object) => true);
    const { rerender } = render(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));
    fireEvent.change(screen.getByPlaceholderText('notes.startWriting'), { target: { value: 'Milk, eggs' } });

    rerender(<NotesSection notes={[makeNote({ updatedAt: new Date('2026-01-03') })]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    back();

    expect(onSaveNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'n1', body: 'Milk, eggs' }));
    await act(async () => {});
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.savedAsCopy' }));
  });
});

describe('NotesSection restoring drafts', () => {
  it('reopens unsaved notes from an earlier session', async () => {
    store.put(noteDraft(null, 'New, never saved', 2));
    store.put(noteDraft('n1', 'Milk, bread', 1));
    const onEditingChange = vi.fn();
    render(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} onEditingChange={onEditingChange} />);

    await waitFor(() => expect(screen.getByDisplayValue('New, never saved')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByDisplayValue('Milk, bread')).toBeInTheDocument());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.draftRestored' }));
    expect(onEditingChange).toHaveBeenLastCalledWith(true);
  });

  it('does not save a kept draft over a note changed elsewhere since', async () => {
    store.put(noteDraft('n1', 'Milk, bread'));
    const onSaveNote = vi.fn(async (_note: object) => true);
    render(<NotesSection notes={[makeNote({ body: 'Milk, oat milk', updatedAt: new Date('2026-01-03') })]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    await waitFor(() => expect(screen.getByDisplayValue('Milk, bread')).toBeInTheDocument());

    back();

    expect(onSaveNote).toHaveBeenCalledWith(expect.objectContaining({ body: 'Milk, bread' }));
    expect(onSaveNote.mock.calls[0][0]).not.toHaveProperty('id');
  });

  it('saves a kept draft over its note when only the version changed since', async () => {
    store.put(noteDraft('n1', 'Milk, bread'));
    const onSaveNote = vi.fn(async (_note: object) => true);
    render(<NotesSection notes={[makeNote({ updatedAt: new Date('2026-01-03') })]} allTags={[]} onSaveNote={onSaveNote} onDeleteNote={vi.fn()} />);
    await waitFor(() => expect(screen.getByDisplayValue('Milk, bread')).toBeInTheDocument());

    back();

    expect(onSaveNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'n1', body: 'Milk, bread' }));
  });

  it('reopens nothing until the full notes are loaded', async () => {
    store.put(noteDraft('n1', 'Milk, bread'));
    const props = { notes: [makeNote({ body: '' })], allTags: [], onSaveNote: vi.fn(), onDeleteNote: vi.fn() };
    const { rerender } = render(<NotesSection {...props} draftsReady={false} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(store.loadEditorDrafts).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue('Milk, bread')).not.toBeInTheDocument();

    rerender(<NotesSection {...props} notes={[makeNote()]} draftsReady />);
    await waitFor(() => expect(screen.getByDisplayValue('Milk, bread')).toBeInTheDocument());
  });

  it('waits until the journal is unlocked to read drafts', async () => {
    store.loadEditorDrafts.mockResolvedValueOnce(null);
    const { rerender } = render(<NotesSection notes={[]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} />);
    await waitFor(() => expect(store.loadEditorDrafts).toHaveBeenCalledTimes(1));

    store.put(noteDraft('n1', 'Milk, bread'));
    rerender(<NotesSection notes={[makeNote()]} allTags={[]} onSaveNote={vi.fn()} onDeleteNote={vi.fn()} />);

    await waitFor(() => expect(screen.getByDisplayValue('Milk, bread')).toBeInTheDocument());
  });
});
