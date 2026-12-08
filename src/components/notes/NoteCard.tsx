import { useEffect, useMemo, useRef, useState } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Edit3, Tag, Trash2 } from "lucide-react";
import { format } from "date-fns";
import { getDateLocale } from "@/utils/dateLocale";
import { MarkdownEditor } from "@/components/editor/MarkdownEditor";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { useToast } from "@/hooks/use-toast";
import { useTranslation } from "react-i18next";
import { noteSchema, tagSchema } from "@/utils/validation";
import { extractInlineTags, mergeInlineTags } from "@/utils/inlineTags";
import type { JournalEntryData } from "@/components/journal/JournalEntry";
import { sameStringArrays, useEditorDraft } from "@/hooks/useEditorDraft";
import type { EditorDraft, EditorDraftContent } from "@/services/editorDraftStore";
import { dismissOpenLayer } from "@/utils/dismissOpenLayer";
import { DiscardChangesDialog } from "@/components/editor/DiscardChangesDialog";
import { FloatingSaveButton } from "@/components/editor/FloatingSaveButton";
import { useFloatingSave } from "@/hooks/useFloatingSave";
import { editableSignature, sameEditableContent } from "@/utils/editableContent";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

export interface NoteSaveData {
  id?: string;
  title: string;
  body: string;
  tags: string[];
}

interface NoteCardProps {
  note?: JournalEntryData;
  /** All known tags (journal + notes) for suggestions and inline autocomplete. */
  allTags?: string[];
  /** May resolve to false when the save failed; the edit is then kept as a draft. */
  onSave: (note: NoteSaveData) => void | Promise<boolean>;
  onDelete?: (id: string) => void;
  onCancel?: () => void;
  isEditing?: boolean;
  /** Reports when this card's editor opens or closes. */
  onEditingChange?: (isEditing: boolean) => void;
  /** Opens the editor (to bring back unsaved content kept from an earlier session). */
  openEditor?: boolean;
}

export const NoteCard = ({ note, allTags = [], onSave, onDelete, onCancel, isEditing = false, onEditingChange, openEditor = false }: NoteCardProps) => {
  const [isEditMode, setIsEditMode] = useState(isEditing);
  const [title, setTitle] = useState(note?.title || "");
  const [body, setBody] = useState(note?.body || "");
  const [tags, setTags] = useState<string[]>(note?.tags || []);
  const [tagInput, setTagInput] = useState("");
  const [showTagSuggestions, setShowTagSuggestions] = useState(false);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const { toast } = useToast();
  const { t, i18n } = useTranslation();

  const draftContent = useMemo<EditorDraftContent>(() => ({ title, body, tags }), [title, body, tags]);
  // What the editor shows when it opens: the note as it was then, and its
  // version. An untouched editor follows newer versions (e.g. from sync); once
  // edited it keeps this one, so a newer one whose writing differs is never
  // saved over. `signature` is set when a kept draft brings its own base.
  const [base, setBase] = useState(() => ({
    note,
    version: note ? note.updatedAt.getTime() : null as number | null,
    signature: null as string | null,
  }));
  // A new note counts once it holds text, so an untouched one is never stored.
  const isDirty = base.note
    ? title !== (base.note.title || "") || body !== (base.note.body || "") || !sameStringArrays(tags, base.note.tags || [])
    : title.trim() !== "" || body.trim() !== "";

  const editorRef = useRef<HTMLDivElement>(null);
  const saveBarRef = useRef<HTMLDivElement>(null);
  const showFloatingSave = useFloatingSave(editorRef, saveBarRef, isEditMode);

  // Unsaved content kept from an earlier session or a failed save comes back
  // when the editor opens, with the version it was written against.
  const restore = (kept: EditorDraft) => {
    setTitle(kept.content.title ?? "");
    setBody(kept.content.body ?? "");
    setTags(kept.content.tags ?? []);
    // A draft that does not know its base ('') counts any newer version as changed.
    setBase(prev => ({ ...prev, version: kept.baseVersion, signature: kept.baseSignature ?? '' }));
    toast({ title: t('editor.draftRestored'), description: t('editor.draftRestoredDesc') });
  };

  // Only worked out while editing, for the draft.
  const baseSignature = useMemo(
    () => (isEditMode && base.note ? base.signature ?? editableSignature(base.note) : null),
    [isEditMode, base],
  );

  const draft = useEditorDraft({
    kind: 'note',
    entryId: note?.id ?? null,
    baseVersion: base.version,
    baseSignature,
    active: isEditMode,
    dirty: isDirty,
    content: draftContent,
    onRestore: restore,
  });

  const setEditMode = (editing: boolean) => {
    setIsEditMode(editing);
    onEditingChange?.(editing);
  };

  // Report an editor that opens on mount, and one that goes away while open.
  useEffect(() => {
    if (isEditing) onEditingChange?.(true);
    return () => onEditingChange?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Leaving the editor (Android back, the header's back arrow, switching
  // views) keeps the edit: it is saved as if Save were pressed. If it cannot be
  // saved yet (no text), the editor stays open and says why.
  const leaveRef = useRef<() => void>(() => {});
  leaveRef.current = () => {
    if (!isEditMode) return;
    // A dialog open over the editor (e.g. "Discard changes?") closes first;
    // the editor stays as it is.
    if (dismissOpenLayer()) return;
    if (isDirty) handleSave();
    else closeEditor();
  };
  useEffect(() => {
    const onBack = () => leaveRef.current();
    window.addEventListener('app:back', onBack);
    return () => window.removeEventListener('app:back', onBack);
  }, []);

  // Sync state when the note prop updates (e.g. after cloud sync), but never
  // over the user's edits. A note whose writing is unchanged (a reload) leaves
  // the fields be.
  useEffect(() => {
    if (!note || (isEditMode && isDirty)) return;
    const version = note.updatedAt.getTime();
    const rebase = (prev: typeof base) =>
      prev.note === note && prev.version === version && prev.signature === null ? prev : { note, version, signature: null };
    if (!isDirty && base.note && (base.note === note || sameEditableContent(base.note, note))) {
      if (version !== base.version) setBase(rebase);
      return;
    }
    setBase(rebase);
    setTitle(note.title || "");
    setBody(note.body || "");
    setTags(note.tags || []);
  }, [note, isDirty, isEditMode, base]);

  // Opened from outside, to bring back unsaved content.
  useEffect(() => {
    if (openEditor && !isEditMode) setEditMode(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openEditor]);

  const autocompleteTags = Array.from(new Set([...allTags, ...tags]));

  const inlineTags = extractInlineTags(body).filter(
    tag => !tags.some(existing => existing.toLowerCase() === tag.toLowerCase())
  );

  const filteredTagSuggestions = autocompleteTags
    .filter(tag => !tags.includes(tag))
    .filter(tag => tag.toLowerCase().includes(tagInput.toLowerCase()))
    .slice(0, 8);

  const addTag = (tag: string) => {
    const result = tagSchema.safeParse(tag.trim());
    if (!result.success) {
      toast({
        title: t('journalEntry.invalidTag'),
        description: result.error.errors[0].message,
        variant: "destructive",
      });
      return;
    }
    if (tags.length >= 20) {
      toast({
        title: t('journalEntry.maxTags'),
        description: t('journalEntry.maxTagsDesc'),
        variant: "destructive",
      });
      return;
    }
    if (!tags.includes(result.data)) {
      setTags([...tags, result.data]);
    }
    setTagInput("");
    setShowTagSuggestions(false);
  };

  const handleTagKeyDown = (e: React.KeyboardEvent) => {
    if (showTagSuggestions && filteredTagSuggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedSuggestionIndex(prev => (prev < filteredTagSuggestions.length - 1 ? prev + 1 : prev));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedSuggestionIndex(prev => (prev > 0 ? prev - 1 : 0));
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        addTag(filteredTagSuggestions[selectedSuggestionIndex]);
        return;
      }
    }
    if (e.key === 'Enter' && tagInput.trim()) {
      e.preventDefault();
      addTag(tagInput);
    }
  };

  const handleSave = () => {
    const finalTags = mergeInlineTags(tags, body);
    try {
      noteSchema.parse({ title, body, tags: finalTags });
    } catch (error) {
      const firstError = error && typeof error === 'object' && 'errors' in error ? (error.errors as Array<{message?: string}>)[0] : undefined;
      toast({
        title: t('journalEntry.validationError'),
        description: firstError?.message || t('journalEntry.validationErrorDesc'),
        variant: "destructive",
      });
      return;
    }
    // The writing was changed elsewhere since this edit began: the edit is
    // saved as a separate note, so neither version is lost. A newer version
    // with the same writing is saved over.
    const savesAsCopy = !!note && !!base.note && base.version !== null && note.updatedAt.getTime() !== base.version &&
      (base.signature !== null ? editableSignature(note) !== base.signature : !sameEditableContent(note, base.note));
    const saveResult = onSave({
      ...(note?.id && !savesAsCopy && { id: note.id }),
      title,
      body,
      tags: finalTags,
    });
    draft.settleSave(saveResult, { title, body, tags: finalTags });
    if (savesAsCopy) {
      void Promise.resolve(saveResult).then((ok) => {
        if (ok !== false) toast({ title: t('editor.savedAsCopy'), description: t('editor.savedAsCopyDesc') });
      });
    }
    setTags(finalTags);
    setEditMode(false);
  };

  // Closes without saving and drops the draft.
  const closeEditor = () => {
    draft.discard();
    setConfirmDiscardOpen(false);
    if (note) {
      setTitle(note.title || "");
      setBody(note.body || "");
      setTags(note.tags || []);
    }
    setEditMode(false);
    onCancel?.();
  };

  const handleCancel = () => {
    if (isDirty) setConfirmDiscardOpen(true);
    else closeEditor();
  };

  if (isEditMode) {
    return (
      <Card ref={editorRef} className="space-y-5 rounded-2xl border-border bg-card p-5 shadow-medium sm:p-6">
        <Input
          placeholder={t('notes.titlePlaceholder')}
          aria-label={t('notes.titlePlaceholder')}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="h-auto border-0 bg-transparent p-0 text-2xl font-semibold leading-tight focus-visible:ring-0 focus-visible:ring-offset-0 placeholder:text-muted-foreground/70 md:text-2xl"
        />

        <MarkdownEditor
          value={body}
          onChange={setBody}
          placeholder={t('notes.startWriting')}
          availableTags={autocompleteTags}
        />

        <div className="flex items-center gap-3">
          <Tag aria-hidden="true" className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
          <div className="relative min-w-0 flex-1">
            <Input
              placeholder={t('journalEntry.addTagsPlaceholder')}
              value={tagInput}
              onChange={(e) => {
                setTagInput(e.target.value);
                setShowTagSuggestions(e.target.value.length > 0);
                setSelectedSuggestionIndex(0);
              }}
              onKeyDown={handleTagKeyDown}
              onFocus={() => setShowTagSuggestions(tagInput.length > 0)}
              onBlur={() => setTimeout(() => setShowTagSuggestions(false), 200)}
              aria-label={t('journalEntry.addTagsPlaceholder')}
              className="border-0 bg-transparent p-0 focus-visible:ring-0 focus-visible:ring-offset-0"
            />
            {showTagSuggestions && filteredTagSuggestions.length > 0 && (
              <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-48 overflow-y-auto rounded-xl border border-border bg-popover shadow-medium">
                {filteredTagSuggestions.map((tag, index) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => addTag(tag)}
                    className={`w-full px-3 py-2 text-left text-sm transition-colors ${
                      index === selectedSuggestionIndex
                        ? 'bg-accent text-accent-foreground'
                        : 'hover:bg-accent hover:text-accent-foreground'
                    }`}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {(tags.length > 0 || inlineTags.length > 0) && (
          <div className="flex flex-wrap gap-2">
            {tags.map(tag => (
              <Badge
                key={tag}
                variant="secondary"
                className="cursor-pointer rounded-full font-normal transition-colors hover:bg-destructive hover:text-destructive-foreground"
                onClick={() => setTags(tags.filter(t2 => t2 !== tag))}
              >
                {tag} ×
              </Badge>
            ))}
            {inlineTags.map(tag => (
              <Badge
                key={`inline-${tag}`}
                variant="outline"
                className="rounded-full font-normal text-muted-foreground"
                title={t('journalEntry.inlineTagBadgeHint')}
              >
                #{tag}
              </Badge>
            ))}
          </div>
        )}

        <div ref={saveBarRef} className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
          <Button variant="ghost" onClick={handleCancel} className="rounded-full">
            {t('common.cancel')}
          </Button>
          <Button onClick={handleSave} className="rounded-full px-5">
            {t('notes.saveNote')}
          </Button>
        </div>
        <DiscardChangesDialog open={confirmDiscardOpen} onOpenChange={setConfirmDiscardOpen} onDiscard={closeEditor} />
        {showFloatingSave && <FloatingSaveButton onSave={handleSave}>{t('notes.saveNote')}</FloatingSaveButton>}
      </Card>
    );
  }

  if (!note) return null;

  return (
    <Card className="group/note rounded-2xl border-border bg-card p-5 shadow-soft transition-shadow duration-300 hover:shadow-medium sm:p-6">
      <div className="mb-2 flex items-center justify-between gap-3">
        <p className="eyebrow min-w-0">
          {t('notes.updated', {
            date: format(note.updatedAt, 'PPp', { locale: getDateLocale(i18n.language) }),
          })}
        </p>

        {/* Actions stay quiet until the note has attention; always visible on touch. */}
        <div className="-mr-2 flex flex-shrink-0 gap-0.5 text-muted-foreground transition-opacity sm:opacity-60 sm:group-hover/note:opacity-100 sm:group-focus-within/note:opacity-100">
          <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-9 sm:w-9" onClick={() => setEditMode(true)} aria-label={t('common.edit')}>
            <Edit3 aria-hidden="true" className="h-5 w-5" />
          </Button>
          {onDelete && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-9 sm:w-9" aria-label={t('common.delete')}>
                  <Trash2 aria-hidden="true" className="h-5 w-5" />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t('notes.deleteConfirmTitle')}</AlertDialogTitle>
                  <AlertDialogDescription>{t('notes.deleteConfirmDesc')}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={() => onDelete(note.id)}
                    className="bg-destructive hover:bg-destructive/90"
                  >
                    {t('common.delete')}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </div>

      {note.title ? (
        <h3 className="mb-3 text-2xl font-semibold leading-tight text-foreground [overflow-wrap:anywhere]">{note.title}</h3>
      ) : (
        <h3 className="mb-3 text-2xl font-semibold italic leading-tight text-muted-foreground">{t('notes.title')}</h3>
      )}

      <div className="reading prose text-foreground dark:prose-invert">
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>
          {note.body}
        </ReactMarkdown>
      </div>

      {note.tags.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2 text-sm text-muted-foreground">
          {note.tags.map(tag => (
            <span key={tag} className="rounded-full border border-border px-3 py-1">{tag}</span>
          ))}
        </div>
      )}
    </Card>
  );
};
