import {test, expect, load} from './fixtures.mjs';

test('screenshots render inline and open at actual size while SVG lines remain reviewable', async ({f, app, page}) => {
  const rasters = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1800;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#4d91c6';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return ['png', 'jpeg'].map(format => canvas.toDataURL('image/' + format).split(',')[1]);
  });
  await f.put('wide.PNG', Buffer.from(rasters[0], 'base64'));
  for (const name of ['screen.JPG', 'screen.jpeg']) await f.put(name, Buffer.from(rasters[1], 'base64'));
  await f.put('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15"/></svg>');
  await f.put('broken.png', 'invalid image');
  await load(page, app);
  for (const [name, width] of [['wide.PNG', 1800], ['screen.JPG', 1800], ['screen.jpeg', 1800], ['icon.svg', 32]]) {
    const button = page.getByRole('button', {name:'View ' + name + ' at actual size', exact:true});
    await button.scrollIntoViewIfNeeded();
    await expect(button.locator('img')).toHaveJSProperty('naturalWidth', width);
  }
  const wide = page.getByRole('button', {name:'View wide.PNG at actual size', exact:true});
  await wide.click();
  const dialog = page.getByRole('dialog', {name:'wide.PNG'});
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('img')).toHaveJSProperty('clientWidth', 1800);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(wide).toBeFocused();
  await expect(page.getByText('This image could not be displayed.')).toBeVisible();
  await expect(page.getByRole('button', {name:'Comment on icon.svg new line 1'})).toBeVisible();
});
