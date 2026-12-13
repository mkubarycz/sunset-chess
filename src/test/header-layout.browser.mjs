export async function checkHeaderLayout(page, origin) {
  const results = [];
  for (const width of [375, 1024]) {
    await page.setViewportSize({ width, height: 812 });
    for (const mode of ['react', 'ssr']) {
      for (const name of ['Synthetic account', 'Synthetic extraordinarily long account name with many characters']) {
        await page.goto(`${origin}/src/test/header-layout.fixture.html?mode=${mode}&name=${encodeURIComponent(name)}`);
        for (const label of ['Settings', name]) {
          const trigger = page.locator('.nav-trigger').filter({ hasText: label });
          await trigger.click();
          const panel = page.locator('.nav-menu-panel:visible');
          await panel.waitFor();
          const bounds = await panel.boundingBox();
          if (!bounds || bounds.x < 0 || bounds.x + bounds.width > width + 0.5) {
            throw new Error(`Clipped dropdown: ${JSON.stringify({ mode, width, name, label, bounds })}`);
          }
          if (width > 720) {
            const anchor = await trigger.boundingBox();
            if (!anchor || Math.abs(bounds.x + bounds.width - anchor.x - anchor.width) > 0.5) {
              throw new Error('Desktop dropdown no longer aligns with its own trigger.');
            }
          }
          const controls = panel.locator('a,button,input');
          for (let i = 0; i < await controls.count(); i += 1) {
            const control = controls.nth(i);
            const b = await control.boundingBox();
            if (!b || b.x < 0 || b.x + b.width > width + 0.5 || b.y < 0 || b.y + b.height > 812) {
              throw new Error(`Unreachable control: ${JSON.stringify({ mode, width, label, b })}`);
            }
            await control.click({ trial: true });
          }
          if (mode === 'react' && label === 'Settings') {
            if (!await panel.locator('button').first().evaluate((el) => el === document.activeElement)) {
              throw new Error('React first control was not focused.');
            }
            await page.keyboard.press('End');
            if (!await panel.locator('a').last().evaluate((el) => el === document.activeElement)) {
              throw new Error('React End focus failed.');
            }
          }
          await page.keyboard.press('Escape');
          if (await panel.count() || !await trigger.evaluate((el) => el === document.activeElement)) {
            throw new Error('Escape dismissal or trigger focus return failed.');
          }
          results.push({ mode, width, nameLength: name.length, label, left: bounds.x, right: bounds.x + bounds.width });
        }
      }
    }
  }
  return results;
}
