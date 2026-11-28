// Switch a second-level view, whichever control the screen is showing.
//
// Assign, Map, Review, Calls and Manage all use the same segmented control,
// and on a phone a row that genuinely will not fit becomes a dropdown instead
// of wrapping onto three lines or clipping the last label. The caller's six
// views are the row that does not fit: at 390px "Confirming tomorrow" used to
// run off the side of the screen.
//
// On the caller's screen at phone width the control is not on the page at all
// — it is behind the "Filter" button, because the practice being called and
// the number have to be on the first screenful and three dropdowns above them
// were what pushed the number off it. The buttons stay in the DOM throughout
// and stay the thing that is clicked, so this only has to find the route a
// person would take to them.
async function pickView(page, scope, view) {
  // Second-level tabs say data-view; the Data pane's list of sections says
  // data-data. Both fall back to the same dropdown, so this takes either.
  const btn = page.locator(
    `${scope} [data-view="${view}"], ${scope} [data-data="${view}"]`).first();
  if (await btn.isVisible().catch(() => false)) {
    await btn.click();
    await page.waitForTimeout(600);
    return;
  }

  // The select that stands in for the row sits immediately before it.
  const sel = page.locator(`${scope}`).locator('xpath=preceding-sibling::select[1]');
  if (await sel.isVisible().catch(() => false)) {
    await sel.selectOption(view);
    await page.waitForTimeout(600);
    return;
  }

  // Neither is on screen: the whole control is in a sheet. Open it, switch,
  // and put the page back the way a person would leave it.
  const open = page.locator('#btnCallFilters');
  if (await open.isVisible().catch(() => false)) {
    await open.click();
    await page.waitForTimeout(500);
    const inSheet = page.locator(`#callFilterHome [data-view="${view}"]`).first();
    if (await inSheet.isVisible().catch(() => false)) {
      await inSheet.click();
    } else {
      const sheetSel = page.locator('#callFilterHome select.segsel');
      if (await sheetSel.count()) await sheetSel.selectOption(view);
    }
    await page.waitForTimeout(400);
    const done = page.locator('#cfDone');
    if (await done.isVisible().catch(() => false)) await done.click();
    await page.waitForTimeout(700);
    return;
  }

  // Some views are deliberately not tabs — Review's visit log and debrief
  // reader are reached from links inside the Overall tab, because neither is
  // a question somebody opens the page to ask. A person gets to them by
  // following a link; so does this.
  const link = page.locator(`a[href*="view=${view}"]`).first();
  if (await link.count()) {
    await link.click();
    await page.waitForTimeout(800);
    return;
  }

  // Or straight at it by address, which is what those links are. Used when the
  // link itself lives on a tab that is not the one currently open.
  if (await page.locator(`#v-${view}`).count()) {
    const url = new URL(page.url());
    url.searchParams.set('view', view);
    await page.goto(url.toString(), { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    return;
  }

  throw new Error(`no way to reach the "${view}" view`);
}

module.exports = { pickView };
