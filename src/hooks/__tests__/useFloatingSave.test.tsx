import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { useFloatingSave } from '../useFloatingSave';

type Callback = (records: Array<{ target: Element; isIntersecting: boolean }>) => void;
let callback: Callback;
let observed: Element[] = [];

beforeEach(() => {
  observed = [];
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: Callback) { callback = cb; }
    observe(el: Element) { observed.push(el); }
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

const Harness = ({ active }: { active: boolean }) => {
  const editor = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const show = useFloatingSave(editor, bar, active);
  return (
    <div ref={editor}>
      <div ref={bar} />
      {show && <span>floating save</span>}
    </div>
  );
};

describe('useFloatingSave', () => {
  it('shows only while the editor is on screen and its Save button is not', () => {
    render(<Harness active />);
    const [editor, bar] = observed;

    act(() => callback([{ target: editor, isIntersecting: true }, { target: bar, isIntersecting: true }]));
    expect(screen.queryByText('floating save')).not.toBeInTheDocument();

    act(() => callback([{ target: bar, isIntersecting: false }]));
    expect(screen.getByText('floating save')).toBeInTheDocument();

    act(() => callback([{ target: editor, isIntersecting: false }]));
    expect(screen.queryByText('floating save')).not.toBeInTheDocument();
  });

  it('never shows for a closed editor', () => {
    render(<Harness active={false} />);
    expect(observed).toHaveLength(0);
    expect(screen.queryByText('floating save')).not.toBeInTheDocument();
  });
});
