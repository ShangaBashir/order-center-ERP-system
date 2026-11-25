const { test, expect, login, ADMIN, USER } = require('./helpers');

for (const who of [ADMIN, USER]) {
  test(`mobile 390px: no horizontal overflow on any tab (${who === ADMIN ? 'admin' : 'user'})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const overflow = async (label) => {
      // wait for toasts to go away, then check whether the page can be scrolled sideways
      await page.waitForTimeout(400);
      const m = await page.evaluate(() => {
        const cw = document.documentElement.clientWidth;
        window.scrollTo(10000, window.scrollY);
        const sx = window.scrollX; window.scrollTo(0, window.scrollY);
        const wide = [...document.querySelectorAll('body *')].filter(e => {
          const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
          return r.width > 0 && r.right > cw + 1 && cs.position !== 'fixed' && !e.closest('[style*="position: fixed"], .fixed');
        }).slice(0, 3).map(e => `${e.tagName}.${String(e.className).slice(0, 60)} right=${Math.round(e.getBoundingClientRect().right)}`);
        return { cw, sw: document.documentElement.scrollWidth, scrollX: sx, wide };
      });
      return { label, ...m, bad: m.scrollX > 0 || m.sw > m.cw + 1 };
    };
    const results = [await overflow('login')];
    await login(page, who);
    await page.waitForTimeout(3500); // let the welcome toast leave
    results.push(await overflow('overview'));
    for (const name of ['Ledger', 'Partners', 'Settings']) {
      const b = page.locator('button:visible', { hasText: new RegExp(`^\\s*${name}\\s*$`) });
      if (!(await b.count())) continue;
      await b.first().click();
      await page.waitForTimeout(400);
      results.push(await overflow(name));
    }
    test.info().annotations.push({ type: 'overflow', description: JSON.stringify(results) });
    expect(results.filter(r => r.bad), 'pages wider than 390px').toEqual([]);
  });
}
