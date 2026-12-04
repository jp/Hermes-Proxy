// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { installPageHelpers, PAGE_HELPERS_SOURCE, type PageHelpers, type PageSnapshot } from '../../electron/src/main/page-script';

const helpers = () => (window as unknown as { __hermes: PageHelpers }).__hermes;

const load = (html: string) => {
  document.body.innerHTML = html;
  delete (window as any).__hermes;
  installPageHelpers();
  // jsdom lays nothing out: visibility is read from styles.
  helpers().layout = false;
};

describe('page helpers', () => {
  beforeEach(() => {
    document.title = 'Shop';
  });

  it('describes a page as headings and things to act on, each with a ref', () => {
    load(`
      <h1>Products</h1>
      <a href="/cart">Cart <span>(2)</span></a>
      <form>
        <label for="q">Search</label><input id="q" name="query" placeholder="Find a product">
        <input type="password" name="pw" value="hunter2">
        <input type="hidden" name="csrf" value="x">
        <select name="sort"><option value="p">Price</option><option value="n" selected>Name</option></select>
        <input type="checkbox" name="stock" checked>
        <button disabled>Go</button>
      </form>
      <div style="display:none"><a href="/hidden">Hidden</a></div>
      <script>var x = '<a href="/no">no</a>'</script>
    `);
    const snapshot = helpers().snapshot() as PageSnapshot;
    expect(snapshot.title).toBe('Shop');
    expect(snapshot.items).toEqual([
      { kind: 'heading', level: 1, name: 'Products' },
      { ref: 'e1', kind: 'link', name: 'Cart (2)', href: '/cart' },
      { ref: 'e2', kind: 'input', type: 'text', name: 'Search', field: 'query', placeholder: 'Find a product' },
      // A password is never part of the description.
      { ref: 'e3', kind: 'input', type: 'password', name: 'pw', field: 'pw' },
      { ref: 'e4', kind: 'select', name: 'sort', field: 'sort', value: 'Name', options: ['Price', 'Name'] },
      { ref: 'e5', kind: 'input', type: 'checkbox', name: 'stock', field: 'stock', checked: true },
      { ref: 'e6', kind: 'button', name: 'Go', disabled: true },
    ]);
  });

  it('keeps the same ref for an element from one snapshot to the next, and cuts at the limit', () => {
    load('<a href="/a">A</a><a href="/b">B</a><a href="/c">C</a>');
    helpers().snapshot();
    const second = helpers().snapshot({ max: 2 }) as PageSnapshot;
    expect(second.items.map((item) => item.ref)).toEqual(['e1', 'e2']);
    expect(second.more).toBe(1);
  });

  it('adds the text in between when asked, and can describe one part of the page', () => {
    load('<main><p>Free delivery over 50.</p><a href="/x">More</a></main><footer><a href="/y">Terms</a></footer>');
    const withText = helpers().snapshot({ text: true, scope: 'main' }) as PageSnapshot;
    expect(withText.items.map((item) => `${item.kind}:${item.name}`)).toEqual(['text:Free delivery over 50.', 'link:More']);
  });

  it('finds an element by ref, by text and by selector, and says why when it cannot', () => {
    load('<nav><a href="/in">Sign in to your account</a></nav><button>Sign in</button><p>Please sign in</p>');
    helpers().snapshot();
    expect(helpers().locate('e2')).toMatchObject({ description: 'button "Sign in"' });
    // The exact text wins over elements that merely contain it.
    expect(helpers().locate('text=sign in')).toMatchObject({ description: 'button "Sign in"' });
    expect(helpers().locate('nav a')).toMatchObject({ description: 'link "Sign in to your account"' });
    expect(helpers().locate('e99')).toEqual({ error: expect.stringContaining('No element e99') });
    expect(helpers().locate('text=Register')).toEqual({ error: expect.stringContaining('No visible element') });
    expect(helpers().locate('a[')).toEqual({ error: expect.stringContaining('not a valid CSS selector') });
    document.querySelector('button')!.remove();
    expect(helpers().locate('e2')).toEqual({ error: expect.stringContaining('no longer on the page') });
  });

  it('makes a link that would open a new tab open in place', () => {
    load('<a href="/doc" target="_blank"><b>Doc</b></a>');
    helpers().locate('b');
    expect(document.querySelector('a')!.hasAttribute('target')).toBe(false);
  });

  it('chooses an option by its text or its value and tells the page', () => {
    load('<select name="sort"><option value="p">Price</option><option value="n">Name</option></select>');
    let changed = 0;
    document.querySelector('select')!.addEventListener('change', () => (changed += 1));
    expect(helpers().select('select', 'name')).toMatchObject({ value: 'Name' });
    expect(document.querySelector('select')!.value).toBe('n');
    expect(helpers().select('select', 'p')).toMatchObject({ value: 'Price' });
    expect(changed).toBe(2);
    expect(helpers().select('select', 'Colour')).toEqual({ error: expect.stringContaining('Options: Price, Name') });
  });

  const SHOP = `
    <ul id="results">
      <li class="item"><h3>Lamp</h3><span class="price">12.99</span><a href="/p/1">View</a></li>
      <li class="item"><h3>Chair</h3><span class="price">45.00</span><a href="/p/2">View</a></li>
      <li class="item is-active"><h3>Desk</h3><span class="price">120.00</span><a href="/p/3">View</a></li>
    </ul>
    <nav><a href="/">Home</a><a href="/a">About</a><a href="/c">Contact</a></nav>`;

  it('pulls rows out of repeated blocks', () => {
    load(SHOP);
    const fields = [{ name: 'name', selector: 'h3' }, { name: 'price', selector: '.price' }, { name: 'link', selector: 'a', attr: 'href' }, { name: 'cls', attr: 'class' }];
    expect(helpers().extract('#results > li', fields, 2)).toEqual({
      count: 3,
      rows: [
        { name: 'Lamp', price: '12.99', link: `${location.origin}/p/1`, cls: 'item' },
        { name: 'Chair', price: '45.00', link: `${location.origin}/p/2`, cls: 'item' },
      ],
    });
    // Without fields: the text and the first link of each row.
    expect((helpers().extract('#results > li') as any).rows[2]).toEqual({ text: 'Desk120.00View', link: `${location.origin}/p/3` });
    expect(helpers().extract('#results > li', [{ name: 'x', selector: 'h9' }])).toMatchObject({ rows: [{ x: null }, { x: null }, { x: null }] });
    expect(helpers().extract('li[')).toEqual({ error: expect.stringContaining('not a valid CSS selector') });
  });

  it('proposes the rows and their parts, data before menus, with selectors that work', () => {
    load(SHOP);
    const { blocks } = helpers().lists();
    expect(blocks[0]).toMatchObject({ selector: '#results > li.item', count: 3 });
    expect(blocks[0].fields).toEqual([
      { selector: 'h3', sample: 'Lamp' },
      { selector: 'span.price', sample: '12.99' },
      { selector: 'a', attr: 'href', sample: `${location.origin}/p/1` },
      { selector: 'a', sample: 'View' },
    ]);
    // A state class (is-active) is not part of the selector: the third row is still a row.
    expect((helpers().extract(blocks[0].selector) as any).count).toBe(3);
    expect(blocks.map((block) => block.selector)).toContain('nav > a');
  });

  it('tells table cells apart by position', () => {
    load('<table><tbody><tr><td>1</td><td>Ann</td></tr><tr><td>2</td><td>Bob</td></tr><tr><td>3</td><td>Cy</td></tr></tbody></table>');
    const { blocks } = helpers().lists();
    expect(blocks[0].fields).toEqual([
      { selector: 'td:nth-child(1)', sample: '1' },
      { selector: 'td:nth-child(2)', sample: 'Ann' },
    ]);
  });

  it('is sent to the browser as a script that installs itself once', () => {
    document.body.innerHTML = '<a href="/a">A</a>';
    delete (window as any).__hermes;
    // eslint-disable-next-line no-eval
    (0, eval)(PAGE_HELPERS_SOURCE);
    const first = helpers();
    (0, eval)(PAGE_HELPERS_SOURCE);
    expect(helpers()).toBe(first);
    expect(Object.keys(window)).not.toContain('__hermes');
  });
});
