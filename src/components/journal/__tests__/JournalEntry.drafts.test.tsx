/**
 * Edits are never silently lost: leaving the editor saves them, a draft is kept
 * while typing, and Cancel asks before throwing typed text away.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { JournalEntry, type JournalEntryData } from '../JournalEntry';

vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/integrations/supabase/client', () => ({
  supabase: { auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'test' } } }) } },
}));
vi.mock('../TitleSuggestion', () => ({ TitleSuggestion: () => null }));
vi.mock('../TagSuggestion', () => ({ TagSuggestion: () => null }));
const store = vi.hoisted(() => ({
  saveEditorDraft: vi.fn(async () => true),
  deleteEditorDraft: vi.fn(async () => {}),
  loadEditorDrafts: vi.fn(async () => []),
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

    type('First thoughts. And more.');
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
        'journal', 'e1', expect.objectContaining({ body: 'Do not lose this.' }), null, false,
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
        'journal', null, expect.objectContaining({ body: 'Half a thought' }), null, false,
      ),
    );
  });

  it('writes the draft at once when the app goes to the background', () => {
    render(<JournalEntry isEditing onSave={vi.fn()} onCancel={vi.fn()} />);
    type('Switching apps');

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    expect(store.saveEditorDraft).toHaveBeenCalledWith(
      'journal', null, expect.objectContaining({ body: 'Switching apps' }), null, false,
    );
  });

  it('writes the draft when the editor goes away mid-edit', () => {
    const { unmount } = render(<JournalEntry isEditing onSave={vi.fn()} onCancel={vi.fn()} />);
    type('Tab switched');
    unmount();

    expect(store.saveEditorDraft).toHaveBeenCalledWith(
      'journal', null, expect.objectContaining({ body: 'Tab switched' }), null, false,
    );
  });

  it('keeps no drafts in the demo', async () => {
    render(<JournalEntry isEditing isDemo onSave={vi.fn()} onCancel={vi.fn()} />);
    type('Demo text');
    await new Promise((r) => setTimeout(r, 900));
    expect(store.saveEditorDraft).not.toHaveBeenCalled();
  });

  it('reopens an entry with its restored draft', () => {
    const onEditingChange = vi.fn();
    render(
      <JournalEntry
        entry={entry()}
        onSave={vi.fn()}
        onEditingChange={onEditingChange}
        restoreDraft={{ title: 'Monday', body: 'Typed before the app closed.', tags: ['late'], mood: 'great' }}
      />,
    );

    expect(body()).toHaveValue('Typed before the app closed.');
    expect(onEditingChange).toHaveBeenCalledWith(true);
  });
});

describe('JournalEntry cancel', () => {
  it('asks before discarding typed text', async () => {
    const onCancel = vi.fn();
    render(<JournalEntry entry={entry()} onSave={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'journal.editEntry' }));
    type('Not sure about this.');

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
});
