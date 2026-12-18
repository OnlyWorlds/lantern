import { describe, expect, it } from 'vitest';
import { drawsField, markdownHtml, type DrawLinks } from '../src/markdown';

const HELD = '01a1d4ef-0000-7000-8000-000000000084';
const OTHER = '01a1d4ef-0000-7000-8000-000000000099';
const links: DrawLinks = {
  nameOf: (id) => (id === HELD ? 'Ada <the "first">' : null),
  hrefOf: (id) => `#/w/world/e/${id}`,
};

describe('a text field drawn', () => {
  it('draws the standard set: strong, a list, a table', () => {
    const html = markdownHtml('**Tall**, *scarred*\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |', links);
    expect(html).toContain('<strong>Tall</strong>');
    expect(html).toContain('<em>scarred</em>');
    expect(html).toContain('<li>one</li>');
    expect(html).toContain('<table');
  });

  it('never draws raw HTML or a picture, and a script address is no link', () => {
    const html = markdownHtml('<script>alert(1)</script> <img src=x onerror=alert(1)> ![face](https://example.com/a.png) [go](javascript:alert(1))', links);
    // every tag the text wrote stays text; the picture is its alt text as a link to it
    expect(html).not.toMatch(/<script|<img|href="javascript/i);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('>face</a>');
  });

  it('links an element the phone holds to its page, its name in the title, escaped', () => {
    const html = markdownHtml(`Ask [her](ow://character/${HELD}) first.`, links);
    expect(html).toContain(`<a class="md-link" href="#/w/world/e/${HELD}" title="Ada &lt;the &quot;first&quot;&gt;">her</a>`);
  });

  it('draws a link to an element the phone does not hold as its label alone, with nothing of its address', () => {
    const html = markdownHtml(`Ask [him](ow://character/${OTHER}) first.`, links);
    expect(html).toContain('Ask him first.');
    expect(html).not.toContain(OTHER);
    expect(html).not.toContain('ow://');
  });

  it('keeps a line break inside a paragraph', () => {
    expect(markdownHtml('one\ntwo', links)).toBe('<p>one\ntwo</p>');
  });

  it('draws only the fields the SDK names: a description and a story, not a name', () => {
    expect(drawsField('character', 'description')).toBe(true);
    expect(drawsField('narrative', 'story')).toBe(true);
    expect(drawsField('character', 'name')).toBe(false);
    expect(drawsField('character', 'x_note')).toBe(false);
  });
});
