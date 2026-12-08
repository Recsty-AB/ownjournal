/**
 * Edits are never silently lost: leaving the editor saves them, a draft is kept
 * while typing, and Cancel asks before throwing typed text away.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Profiler } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { JournalEntry, type JournalEntryData } from '../JournalEntry';
import { editableSignature } from '@/utils/editableContent';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/integrations/supabase/client', () => ({
  supabase: { auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'test' } } }) } },
}));
vi.mock('../TitleSuggestion', () => ({ TitleSuggestion: () => null }));
vi.mock('../TagSuggestion', () => ({ TagSuggestion: () => null }));
const store = vi.hoisted(() => ({
  saveEditorDraft: vi.fn(async (..._args: unknown[]) => true),
  deleteEditorDraft: vi.fn(async (..._args: unknown[]) => {}),
  loadEditorDrafts: vi.fn(async () => []),
  loadEditorDraft: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock('@/services/editorDraftStore', () => store);

const entry = (overrides: Partial<JournalEntryData> = {}): JournalEntryData => ({
  id: 'e1',
  date: new Date('2026-12-01T09:00:00Z'),
  title: 'Monday',
  body: 'First thoughts.',
  tags: [],
  mood: 'good',
  images: [],
  createdAt: new Date('2026-12-01T09:00:00Z'),
  updatedAt: new Date('2026-12-01T09:00:00Z'),
  ...overrides,
});

const body = () => screen.getByPlaceholderText('journalEntry.startWriting');
const type = (value: string) => fireEvent.change(body(), { target: { value } });
const back = () => act(() => {
  window.dispatchEvent(new CustomEvent('app:back'));
});
const VERSION = new Date('2026-12-01T09:00:00Z').getTime();
// The editor looks for a kept draft when it opens before it writes one.
const settle = () => act(async () => {});
const draftWritten = (body: string) =>
  waitFor(() =>
    expect(store.saveEditorDraft.mock.calls.some((c) => c[0] === 'journal' && (c[3] as { body?: string })?.body === body)).toBe(true),
  { timeout: 3000 });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe('JournalEntry leaving the editor', () => {
  it('saves an edited entry when the user goes back', async () => {
    const onSave = vi.fn(async () => true);
    const onEditingChange = vi.fn();
    render(<JournalEntry entry={entry()} onSave={onSave} onEditingChange={onEditingChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    await settle();

    type('First thoughts. And more.');
    await draftWritten('First thoughts. And more.');
    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1', body: 'First thoughts. And more.' }));
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByPlaceholderText('journalEntry.startWriting')).not.toBeInTheDocument();
    // The draft goes once the save has gone through.
    await waitFor(() => expect(store.deleteEditorDraft).toHaveBeenCalledWith('journal', 'e1', expect.any(Number)));
  });

  it('closes an unchanged entry on back without saving', () => {
    const onSave = vi.fn();
    render(<JournalEntry entry={entry()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));

    back();

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText('journalEntry.startWriting')).not.toBeInTheDocument();
  });

  it('creates nothing from a new entry the user never typed into', async () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    render(<JournalEntry isEditing onSave={onSave} onCancel={onCancel} />);

    back();

    expect(onSave).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 900));
    expect(store.saveEditorDraft).not.toHaveBeenCalled();
  });

  it('saves a new entry with text when the user goes back', () => {
    const onSave = vi.fn(async (_entry: object) => true);
    render(<JournalEntry isEditing onSave={onSave} onCancel={vi.fn()} />);

    type('Written on the bus.');
    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ body: 'Written on the bus.' }));
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('id');
  });

  it('stays open when the entry cannot be saved yet', () => {
    const onSave = vi.fn();
    render(<JournalEntry isEditing onSave={onSave} onCancel={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText('journalEntry.titlePlaceholder'), { target: { value: 'Only a title' } });
    back();

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('journalEntry.titlePlaceholder')).toHaveValue('Only a title');
  });

  it('keeps the edit as a draft when the save fails', async () => {
    const onSave = vi.fn(async () => false);
    render(<JournalEntry entry={entry()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));

    type('Do not lose this.');
    fireEvent.click(screen.getByRole('button', { name: /journalEntry.saveEntry/ }));

    await waitFor(() =>
      expect(store.saveEditorDraft).toHaveBeenCalledWith(
        'journal', 'e1', VERSION, expect.objectContaining({ body: 'Do not lose this.' }), null, false, editableSignature(entry()),
      ),
    );
    expect(store.deleteEditorDraft).not.toHaveBeenCalled();
  });
});

describe('JournalEntry drafts', () => {
  it('keeps a draft while the user types', async () => {
    render(<JournalEntry isEditing onSave={vi.fn()} onCancel={vi.fn()} />);

    type('Half a thought');

    expect(store.saveEditorDraft).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(store.saveEditorDraft).toHaveBeenCalledWith(
        'journal', null, null, expect.objectContaining({ body: 'Half a thought' }), null, false, null,
      ),
    );
  });

  it('writes the draft at once when the app goes to the background', async () => {
    render(<JournalEntry isEditing onSave={vi.fn()} onCancel={vi.fn()} />);
    await settle();
    type('Switching apps');

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    expect(store.saveEditorDraft).toHaveBeenCalledWith(
      'journal', null, null, expect.objectContaining({ body: 'Switching apps' }), null, false, null,
    );
  });

  it('writes the draft when the editor goes away mid-edit', async () => {
    const { unmount } = render(<JournalEntry isEditing onSave={vi.fn()} onCancel={vi.fn()} />);
    await settle();
    type('Tab switched');
    unmount();

    expect(store.saveEditorDraft).toHaveBeenCalledWith(
      'journal', null, null, expect.objectContaining({ body: 'Tab switched' }), null, false, null,
    );
  });

  it('keeps no drafts in the demo', async () => {
    render(<JournalEntry isEditing isDemo onSave={vi.fn()} onCancel={vi.fn()} />);
    type('Demo text');
    await new Promise((r) => setTimeout(r, 900));
    expect(store.saveEditorDraft).not.toHaveBeenCalled();
  });

  it('brings back the draft kept for an entry when its editor opens', async () => {
    store.loadEditorDraft.mockResolvedValueOnce({
      kind: 'journal', entryId: 'e1', baseVersion: VERSION, savedAt: 1,
      content: { title: 'Monday', body: 'Typed before the app closed.', tags: ['late'], mood: 'great' },
    });
    const onEditingChange = vi.fn();
    render(<JournalEntry entry={entry()} onSave={vi.fn()} onEditingChange={onEditingChange} openEditor />);

    await waitFor(() => expect(body()).toHaveValue('Typed before the app closed.'));
    expect(onEditingChange).toHaveBeenCalledWith(true);
    expect(store.loadEditorDraft).toHaveBeenCalledWith('journal', 'e1', null, false);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.draftRestored' }));
  });

  it('offers a new entry the draft waiting for it instead of deleting it', async () => {
    store.loadEditorDraft.mockResolvedValueOnce({
      kind: 'journal', entryId: null, baseVersion: null, savedAt: 1,
      content: { title: '', body: 'Waiting for the next visit.', tags: [] },
    });
    render(<JournalEntry isEditing onSave={vi.fn()} onCancel={vi.fn()} />);

    await waitFor(() => expect(body()).toHaveValue('Waiting for the next visit.'));
  });

  it('leaves alone a kept draft it never loaded when it closes', async () => {
    // Locked journal: the kept draft cannot be read, so it is not this editor's to delete.
    store.loadEditorDraft.mockResolvedValueOnce('locked');
    const onCancel = vi.fn();
    render(<JournalEntry isEditing onSave={vi.fn()} onCancel={onCancel} />);
    await settle();

    back();

    expect(onCancel).toHaveBeenCalled();
    expect(store.deleteEditorDraft).not.toHaveBeenCalled();
  });
});

describe('JournalEntry with a newer version from elsewhere', () => {
  const newer = () => entry({ body: 'Written on the laptop.', updatedAt: new Date('2026-12-02T09:00:00Z') });

  it('never saves an untouched editor over a newer synced version', async () => {
    const onSave = vi.fn();
    const { rerender } = render(<JournalEntry entry={entry()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    await settle();

    rerender(<JournalEntry entry={newer()} onSave={onSave} />);
    // The untouched editor now shows the newer text.
    expect(body()).toHaveValue('Written on the laptop.');

    await new Promise((r) => setTimeout(r, 900));
    expect(store.saveEditorDraft).not.toHaveBeenCalled();

    back();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('does not ask before discarding when only the synced version changed', async () => {
    const onCancel = vi.fn();
    const { rerender } = render(<JournalEntry entry={entry()} onSave={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    rerender(<JournalEntry entry={newer()} onSave={vi.fn()} onCancel={onCancel} />);

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));

    expect(screen.queryByText('editor.discardTitle')).not.toBeInTheDocument();
    expect(onCancel).toHaveBeenCalled();
  });

  it('saves an edit begun on the older version as a separate entry', async () => {
    const onSave = vi.fn(async (_entry: object) => true);
    const { rerender } = render(<JournalEntry entry={entry()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    await settle();
    type('My phone edit.');
    rerender(<JournalEntry entry={newer()} onSave={onSave} />);
    // The user's text stays in the editor.
    expect(body()).toHaveValue('My phone edit.');

    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ body: 'My phone edit.' }));
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('id');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.savedAsCopy' })));
  });

  it('saves a kept draft of an entry changed since as a separate entry', async () => {
    store.loadEditorDraft.mockResolvedValueOnce({
      kind: 'journal', entryId: 'e1', baseVersion: VERSION, baseSignature: editableSignature(entry()), savedAt: 1,
      content: { title: 'Monday', body: 'Phone draft before the app was killed.', tags: [] },
    });
    const onSave = vi.fn(async (_entry: object) => true);
    render(<JournalEntry entry={newer()} onSave={onSave} openEditor />);
    await waitFor(() => expect(body()).toHaveValue('Phone draft before the app was killed.'));

    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ body: 'Phone draft before the app was killed.' }));
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('id');
  });

  it('saves a kept draft over its entry when the entry has not changed since', async () => {
    store.loadEditorDraft.mockResolvedValueOnce({
      kind: 'journal', entryId: 'e1', baseVersion: VERSION, savedAt: 1,
      content: { title: 'Monday', body: 'Phone draft.', tags: [] },
    });
    const onSave = vi.fn(async (_entry: object) => true);
    render(<JournalEntry entry={entry()} onSave={onSave} openEditor />);
    await waitFor(() => expect(body()).toHaveValue('Phone draft.'));

    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1', body: 'Phone draft.' }));
  });
});

describe('JournalEntry with a newer version whose writing is unchanged', () => {
  const bumped = (overrides: Partial<JournalEntryData> = {}) =>
    entry({ updatedAt: new Date('2026-12-02T09:00:00Z'), ...overrides });

  it('saves the edit over the newer version (e.g. after an analysis)', async () => {
    const onSave = vi.fn(async (_entry: object) => true);
    const { rerender } = render(<JournalEntry entry={entry()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    await settle();
    type('Edited while it was analysed.');
    rerender(<JournalEntry entry={bumped()} onSave={onSave} />);

    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1', body: 'Edited while it was analysed.' }));
    await act(async () => {});
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'editor.savedAsCopy' }));
  });

  it('keeps a dream reflection stored while the dream was being edited', async () => {
    const dream = (overrides: Partial<JournalEntryData> = {}) =>
      entry({ type: 'dream', dream: { feelings: ['awe'] }, ...overrides });
    const reflection = {
      version: 1, createdAt: '2026-12-02T09:00:00Z', contentHash: 'h', summary: 'S', themes: [],
      images: [], wakingLinks: [], questions: [], coded: {}, care: 'none',
    } as unknown as JournalEntryData['dreamReflection'];
    const onSave = vi.fn(async (_entry: object) => true);
    const { rerender } = render(<JournalEntry entry={dream()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    await settle();
    fireEvent.change(screen.getByPlaceholderText('dream.editor.placeholder'), { target: { value: 'A longer dream.' } });
    rerender(<JournalEntry entry={dream({ dreamReflection: reflection, updatedAt: new Date('2026-12-02T09:00:00Z') })} onSave={onSave} />);

    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1', body: 'A longer dream.', dreamReflection: reflection }));
  });

  it('saves a kept draft over its entry when only the app changed the entry since', async () => {
    store.loadEditorDraft.mockResolvedValueOnce({
      kind: 'journal', entryId: 'e1', baseVersion: VERSION, baseSignature: editableSignature(entry()), savedAt: 1,
      content: { title: 'Monday', body: 'Phone draft.', tags: [] },
    });
    const onSave = vi.fn(async (_entry: object) => true);
    render(<JournalEntry entry={bumped()} onSave={onSave} openEditor />);
    await waitFor(() => expect(body()).toHaveValue('Phone draft.'));

    back();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1', body: 'Phone draft.' }));
  });

  it('keeps the base fingerprint with the draft of an edit', async () => {
    render(<JournalEntry entry={entry()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    await settle();
    type('Typed.');
    await draftWritten('Typed.');

    expect(store.saveEditorDraft).toHaveBeenLastCalledWith(
      'journal', 'e1', VERSION, expect.objectContaining({ body: 'Typed.' }), null, false, editableSignature(entry()),
    );
  });
});

describe('JournalEntry after a reload', () => {
  it('renders once when the entry comes back unchanged', async () => {
    const commits = vi.fn();
    const view = (e: JournalEntryData) => (
      <Profiler id="entry" onRender={commits}>
        <JournalEntry entry={e} onSave={vi.fn()} />
      </Profiler>
    );
    const { rerender } = render(view(entry()));
    await settle();
    commits.mockClear();

    rerender(view(entry()));
    await settle();

    expect(commits).toHaveBeenCalledTimes(1);
  });
});

describe('JournalEntry cancel', () => {
  it('asks before discarding typed text', async () => {
    const onCancel = vi.fn();
    render(<JournalEntry entry={entry()} onSave={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    await settle();
    type('Not sure about this.');
    await draftWritten('Not sure about this.');

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(screen.getByText('editor.discardTitle')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'editor.keepEditing' }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(body()).toHaveValue('Not sure about this.');

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'editor.discard' }));
    expect(onCancel).toHaveBeenCalled();
    expect(store.deleteEditorDraft).toHaveBeenCalledWith('journal', 'e1');
    expect(screen.getByText('First thoughts.')).toBeInTheDocument();
  });

  it('cancels at once when nothing was typed', () => {
    const onCancel = vi.fn();
    render(<JournalEntry isEditing onSave={vi.fn()} onCancel={onCancel} />);

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));

    expect(screen.queryByText('editor.discardTitle')).not.toBeInTheDocument();
    expect(onCancel).toHaveBeenCalled();
  });

  it('Android back closes the Discard dialog and keeps editing, without saving', async () => {
    const onSave = vi.fn();
    render(<JournalEntry entry={entry()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    type('Not sure about this.');
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(screen.getByText('editor.discardTitle')).toBeInTheDocument();

    back();

    expect(onSave).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('editor.discardTitle')).not.toBeInTheDocument());
    expect(body()).toHaveValue('Not sure about this.');
  });
});
