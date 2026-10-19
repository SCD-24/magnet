import { autosize, fitHeight, MAX_LINES } from './autosize';

const LINE = 24;
const PAD = 12;

describe('fitHeight', () => {
  it('grows with content between one and eight lines', () => {
    expect(fitHeight({ scrollHeight: LINE + PAD, lineHeight: LINE, paddingY: PAD })).toEqual({
      height: LINE + PAD,
      scrollable: false,
    });
    expect(fitHeight({ scrollHeight: 3 * LINE + PAD, lineHeight: LINE, paddingY: PAD })).toEqual({
      height: 3 * LINE + PAD,
      scrollable: false,
    });
  });

  it('never shrinks below one line', () => {
    expect(fitHeight({ scrollHeight: 0, lineHeight: LINE, paddingY: PAD }).height).toBe(LINE + PAD);
  });

  it('fits exactly eight lines without scrolling', () => {
    const scrollHeight = MAX_LINES * LINE + PAD;
    expect(fitHeight({ scrollHeight, lineHeight: LINE, paddingY: PAD })).toEqual({
      height: scrollHeight,
      scrollable: false,
    });
  });

  it('caps at eight lines and scrolls beyond', () => {
    const result = fitHeight({ scrollHeight: 20 * LINE + PAD, lineHeight: LINE, paddingY: PAD });
    expect(result).toEqual({ height: MAX_LINES * LINE + PAD, scrollable: true });
  });

  it('counts padding in the cap and honours a custom cap', () => {
    const result = fitHeight({
      scrollHeight: 100,
      lineHeight: 10,
      paddingY: 20,
      maxLines: 2,
    });
    expect(result).toEqual({ height: 40, scrollable: true });
  });
});

describe('fitHeight with a line floor', () => {
  it('never shrinks below minLines', () => {
    const result = fitHeight({ scrollHeight: 0, lineHeight: LINE, paddingY: PAD, minLines: 2 });
    expect(result).toEqual({ height: 2 * LINE + PAD, scrollable: false });
  });
});

describe('autosize', () => {
  function areaWith(scrollHeight: number): HTMLTextAreaElement {
    const area = document.createElement('textarea');
    area.style.lineHeight = '24px';
    area.style.paddingTop = '6px';
    area.style.paddingBottom = '6px';
    document.body.append(area);
    Object.defineProperty(area, 'scrollHeight', { configurable: true, value: scrollHeight });
    return area;
  }

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('sets height from the measured content', () => {
    const area = areaWith(60);
    autosize(area);
    expect(area.style.height).toBe('60px');
    expect(area.style.overflowY).toBe('hidden');
  });

  it('caps height and enables scrolling for long content', () => {
    const area = areaWith(500);
    autosize(area);
    expect(area.style.height).toBe(`${MAX_LINES * 24 + 12}px`);
    expect(area.style.overflowY).toBe('auto');
  });

  it('applies the given line floor and cap', () => {
    const short = areaWith(10);
    autosize(short, { minLines: 2, maxLines: 4 });
    expect(short.style.height).toBe(`${2 * 24 + 12}px`);
    const long = areaWith(500);
    autosize(long, { minLines: 2, maxLines: 4 });
    expect(long.style.height).toBe(`${4 * 24 + 12}px`);
    expect(long.style.overflowY).toBe('auto');
  });

  it('leaves the element alone when line height is unmeasurable', () => {
    const area = document.createElement('textarea');
    document.body.append(area);
    autosize(area);
    expect(area.style.height).toBe('');
  });
});
