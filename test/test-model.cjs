// 模型座位（面板）：触发器、打开后的角色与焦点、选中负载、滑杆渐变（普通 / 高速档）、切换 Toast 的 3 秒计时、
// 面板打开期间切换模型 / 档位的逐帧稳定性（真机几何：触发器贴右）。
// 回归点：① Toast 的 effect 曾依赖每次渲染都换新的内联回调，流式期间 3 秒计时被反复重置；
// ② 高速档渐变起点曾用 DSH 的 brand 变量（发黑），且非最高档仍是绿底；
// ③ 提交期间整列原生 disabled 变灰并丢焦点；浮层定位经 React 状态再渲染，面板变高的那一帧底边脱开；
//    浮层宽度钉住因为原地改 state 对象从未生效；锚点横向平移时浮层不跟随；
// ④ 面板底部的团队协作开关（真实接线：apply → ctx.inject(['remote','remote.agentTeams']) → 座位 → ModelSeat）：
//    onTeamToggle 曾经从来没人传，开关一点就同步抛错、pending 永不复位（一点就卡死）。
'use strict';
const { open, check, summary, sleep, finish } = require('./cdp.cjs');

const { motion } = require('./motion.cjs');

(async () => {
  const page = await open('model', { port: 9381 });
  try {
    await page.evaluate("window.__h.mount('model')");
    await sleep(100);
    const trig = await page.evaluate("({ text: document.querySelector('#model .dsc-modeltrigger').textContent, aria: document.querySelector('#model .dsc-modeltrigger').getAttribute('aria-label') })");
    check('trigger shows current model + effort', trig.text.includes('GLM-5.4') && trig.text.includes('Max') && trig.aria.includes('GLM-5.4') && trig.aria.includes('Max'), trig);

    await page.evaluate("document.querySelector('#model .dsc-modeltrigger').focus(); document.querySelector('#model .dsc-modeltrigger').click()");
    await sleep(350);
    const panel = await page.evaluate(`(() => {
      const p = document.querySelector('.dsc-popover');
      if (!p) return null;
      const box = (el) => ({ role: el.getAttribute('role'), sel: el.getAttribute('aria-selected'), chk: el.getAttribute('aria-checked'), text: el.textContent });
      const fill = p.querySelector('.dsc-slider-fill');
      const before = fill ? getComputedStyle(fill, '::before') : null;
      return {
        wide: p.classList.contains('dsc-popover--wide'),
        focused: document.activeElement === p,
        tabIndex: p.getAttribute('tabindex'),
        providers: Array.from(p.querySelectorAll('.dsc-modelpop-side [role=option]')).map(box),
        group: p.querySelector('.dsc-modelpop-main').getAttribute('role'),
        groupLabel: p.querySelector('.dsc-modelpop-main').getAttribute('aria-label'),
        radios: Array.from(p.querySelectorAll('[role=radio]')).map(box),
        slider: Boolean(p.querySelector('.dsc-slider')),
        bubbles: p.querySelectorAll('.dsc-slider-bubble').length,
        team: Boolean(p.querySelector('.dsc-switch')),
        gradient: before ? { opacity: before.opacity, image: before.backgroundImage } : null,
        highspeed: fill ? fill.dataset.highspeed : null,
      };
    })()`);
    check('panel opens as a wide dialog that takes focus', panel && panel.wide && panel.focused && panel.tabIndex === '-1', panel && { wide: panel.wide, focused: panel.focused });
    check('provider list is a listbox with aria-selected; active provider selected', panel && panel.providers.length === 3 && panel.providers.map((p) => p.role).join() === 'option,option,option' && panel.providers[1].sel === 'true' && panel.providers.every((p) => p.chk === null), panel && panel.providers);
    check('model rows are radios inside a labelled radiogroup, current model checked', panel && panel.group === 'radiogroup' && panel.radios.length === 2 && panel.radios[0].chk === 'true' && panel.radios[1].chk === 'false', panel && { group: panel.group, label: panel.groupLabel, radios: panel.radios });
    check('max effort shows the blue→green gradient layer with bubbles; slider + team switch present', panel && panel.gradient && panel.gradient.opacity === '1' && /oklch/.test(panel.gradient.image) && panel.gradient.image.includes('rgb(59, 130, 246)') && panel.gradient.image.includes('rgb(34, 197, 94)') && panel.bubbles > 0 && panel.slider && panel.team, panel && { gradient: panel.gradient, bubbles: panel.bubbles, slider: panel.slider, team: panel.team });

    // README 配图（假数据，干净背景）：GLM-5.4 · Max。
    await page.shot('readme-model-full');

    // 键盘焦点环：用真实的 Tab 键把焦点移到 range 输入上（:focus-visible 只认键盘焦点），
    // 环应画在外层容器上（输入自己不画）。
    await page.evaluate("document.querySelectorAll('.dsc-popover [role=radio]')[1].focus()");
    for (const type of ['keyDown', 'keyUp']) {
      await page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    }
    await sleep(80);
    const ring = await page.evaluate("(function () { const r = document.querySelector('.dsc-slider-range'); const s = getComputedStyle(document.querySelector('.dsc-slider')); return { active: document.activeElement === r, outline: s.outlineStyle, width: s.outlineWidth, rangeOutline: getComputedStyle(r).outlineStyle }; })()");
    check('keyboard focus on the slider draws a focus ring on its container', ring.active && ring.outline !== 'none' && parseFloat(ring.width) > 0 && ring.rangeOutline === 'none', ring);
    await page.evaluate("document.querySelector('.dsc-popover').focus()");

    // 选 GLM-5.3-FlashX：目标模型支持同一档位 → 负载带上当前档位；面板保持打开。
    await page.evaluate("document.querySelectorAll('.dsc-popover [role=radio]')[1].click()");
    await sleep(400);
    const picks = await page.evaluate('window.__h.calls.model');
    check('choosing a model submits provider + model + the retained effort', JSON.stringify(picks) === JSON.stringify([{ provider: 'deepseek-official', model: 'glm-5.3-flashx', reasoningEffort: 'max' }]), picks);
    const after = await page.evaluate("({ open: Boolean(document.querySelector('.dsc-popover')), toast: (document.querySelector('.dsc-switchtoast') || {}).textContent || null, highspeed: (document.querySelector('.dsc-slider-fill') || {}).dataset ? document.querySelector('.dsc-slider-fill').dataset.highspeed : null })");
    check('panel stays open; toast announces the switch; FlashX switches the slider to the highspeed variant', after.open && after.toast === '已从 GLM-5.4 切换至 GLM-5.3-FlashX' && after.highspeed === 'true', after);

    // Toast 计时：期间每 250ms 用真实的状态更新强制整棵树重渲染（切 window.__h.lang 不会触发渲染，等于没测），
    // 3 秒后必须消失。用渲染计数证明重渲染确实发生了。
    const born = Date.now();
    const rendersBefore = await page.evaluate('window.__hModelRenders');
    for (let i = 0; i < 9; i += 1) {
      await sleep(250);
      await page.evaluate(`window.__h.reset({ todos: [{ content: 'tick ${i}', status: 'pending' }] })`);
    }
    await sleep(1200);
    const gone = await page.evaluate("({ toast: Boolean(document.querySelector('.dsc-switchtoast')), renders: window.__hModelRenders })");
    gone.elapsed = Date.now() - born;
    check('re-renders really happened during the toast window', gone.renders - rendersBefore >= 6, { before: rendersBefore, after: gone.renders });
    check('toast disappears ~3s after the switch despite re-renders', gone.toast === false && gone.elapsed >= 3000 && gone.elapsed < 4200, gone);

    // Escape 关闭面板，焦点还给触发器。
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(120);
    const closed = await page.evaluate("({ open: Boolean(document.querySelector('.dsc-popover')), focusBack: document.activeElement === document.querySelector('#model .dsc-modeltrigger') })");
    check('Escape closes the panel and returns focus to the trigger', !closed.open && closed.focusBack, closed);

    // 普通重渲染不弹 Toast。
    await page.evaluate("window.__h.reset({ todos: [{ content: 'x', status: 'pending' }] })");
    await sleep(80);
    check('no toast on plain re-renders', (await page.evaluate("Boolean(document.querySelector('.dsc-switchtoast'))")) === false);

    // ---- 面板打开期间切换模型 / 档位的稳定性（真机几何）----
    // 真机上触发器在 composer 底行右侧、紧挨发送按钮：贴右——文字一变宽，右边沿不动、左边沿移动。
    // 宿主 ModelDirectory.select 至少推两次快照：先置 pending（提交期间），再落 current / 清 pending。
    // 视口放到 1200 宽：浮层不被右沿夹住（被夹住时 left 本来就不动，位移为 0 的断言会假通过）。
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
    const GLM = "{ provider: 'deepseek-official', model: 'glm-5.4', reasoningEffort: 'max' }";
    const FLASHX = "{ provider: 'deepseek-official', model: 'glm-5.3-flashx', reasoningEffort: 'max' }";
    const openPanel = async (current = GLM) => {
      await page.evaluate(`window.__h.model(${current}); window.__h.mount('model')`);
      await sleep(150);
      await page.evaluate("document.querySelector('#model .dsc-modeltrigger').focus(); document.querySelector('#model .dsc-modeltrigger').click()");
      await sleep(350);
    };
    const sample = async (action, ms = 1300) => motion(await page.evaluate(`window.__h.frames(() => { ${action} }, ${ms})`));
    // 「纹丝不动」= 浮层左沿 / 宽度 / 底边间距逐帧不变、浮层到触发器右沿的距离不变、行从不变灰、
    // 浮层里不出现原生 disabled。
    const still = (label, m, extra) => check(label, m.popLeft === 0 && m.popWidth === 0 && m.gapError === 0 && m.edgeOffset === 0 && m.dimFrames === 0 && m.nativeDisabled === 0 && (extra ? extra(m) : true), m);
    const rigid = (m) => m.popTop === 0;
    // 触发器贴右：右沿与字形槽的几何不随文字变化。
    const rightAnchored = (m) => m.trigRight.min === m.trigRight.max && m.glyphWidth.min === m.glyphWidth.max && m.trigHeight.min === m.trigHeight.max;
    const keptRow = (m) => m.focus.length === 1 && m.focus[0] === 'row';
    await openPanel();
    const geo = await page.evaluate("({ pop: window.__h.rect('.dsc-popover'), trig: window.__h.rect('#model .dsc-modeltrigger'), send: window.__h.rect('#send'), vw: innerWidth })");
    check('panel floats above the trigger; the trigger sits right before the send button (right-anchored) and the panel is unclamped (a horizontal shift would be visible)', geo.pop.left > 12 && geo.pop.left + geo.pop.width < geo.vw - 13 && Math.abs(geo.trig.top - (geo.pop.top + geo.pop.height) - 8) <= 1 && Math.abs(geo.send.left - (geo.trig.left + geo.trig.width) - 12) <= 1, geo);
    const compact = await page.evaluate("(() => { const p = document.querySelector('.dsc-popover').getBoundingClientRect(); const side = document.querySelector('.dsc-modelpop-side').getBoundingClientRect(); const main = document.querySelector('.dsc-modelpop-main').getBoundingClientRect(); return { width: Math.round(p.width), height: Math.round(p.height), side: Math.round(side.width), main: Math.round(main.width), sideOverflow: document.querySelector('.dsc-modelpop-side').scrollWidth > document.querySelector('.dsc-modelpop-side').clientWidth }; })()");
    check('model panel stays at native-menu scale (≤ 280px wide, not the old 347px) and its two columns fit', compact.width >= 240 && compact.width <= 280 && compact.height <= 220 && compact.side === 104 && compact.main > 100 && !compact.sideOverflow, compact);

    // 切到名字更长的模型（GLM-5.4 → GLM-5.3-FlashX，触发器向左变宽）；行先聚焦再点，提交期间焦点不能丢。
    // 提交在途时再点另一行：必须被点击守卫拦住，不重复提交。
    await page.evaluate("window.__modelSelectDelay = 400; window.__modelSelectOrder = 'current-first'");
    const submitsBefore = await page.evaluate('window.__h.calls.model.length');
    const widen = await sample("const row = document.querySelectorAll('.dsc-popover [role=radio]')[1]; row.focus(); row.click(); setTimeout(() => document.querySelectorAll('.dsc-popover [role=radio]')[0].click(), 100);");
    still('model switch (longer name): popover stays put, no row dims, focus stays on the row, trigger stays right-anchored', widen, (m) => rigid(m) && rightAnchored(m) && keptRow(m) && m.trigWidth.max > m.trigWidth.min);
    check('a click on another row while the submit is pending is ignored (no duplicate submit)', (await page.evaluate('window.__h.calls.model.length')) === submitsBefore + 1, await page.evaluate('window.__h.calls.model.slice(-2)'));
    // 切回名字更短的模型（触发器变窄）；回执先到、投影后到。
    await page.evaluate("window.__modelSelectOrder = 'clear-first'");
    const narrow = await sample("const row = document.querySelectorAll('.dsc-popover [role=radio]')[0]; row.focus(); row.click();");
    still('model switch back (shorter name), receipt before projection: popover stays put, no row dims, focus stays on the row', narrow, (m) => rigid(m) && rightAnchored(m) && keptRow(m));
    // 切换档位（Max → High）：滑杆上按一次方向键。档位名紧跟模型名（不再占固定宽度）：触发器贴右、高度不变，
    // 宽度随文字变化并有过渡；浮层与行照旧纹丝不动。
    const effort = await sample("window.__h.pressRange('.dsc-popover .dsc-slider-range', 3)");
    still('effort switch (Max → High): popover stays put, no row dims, trigger stays right-anchored while its width follows the label', effort, (m) => rigid(m) && rightAnchored(m));
    const hug = await page.evaluate("(() => { const n = document.querySelector('#model .dsc-mrow-name').getBoundingClientRect(); const e = document.querySelector('#model .dsc-modelseat-effort'); const r = e.getBoundingClientRect(); return { gap: r.left - n.right, ghost: Boolean(document.querySelector('.dsc-modelseat-effort-ghost')), text: e.textContent }; })()");
    check('the effort label hugs the model name (6px gap, no reserved width)', !hug.ghost && hug.text === 'High' && hug.gap >= 5 && hug.gap <= 7, hug);
    const effortCalls = await page.evaluate('window.__h.calls.model.slice(-3)');
    check('effort switch submits the new level for the current model', JSON.stringify(effortCalls[2]) === JSON.stringify({ provider: 'deepseek-official', model: 'glm-5.4', reasoningEffort: 'high' }), effortCalls);
    // 真机根因（用户截图）：切换后宿主会后台重拉模型列表（status='loading'，列表还在），面板顶上多出
    // 「正在刷新模型列表…」一行，把列表顶下去再弹回来。已有列表时这一行不能出现，面板高度逐帧不变。
    await page.evaluate("window.__modelSelectReload = 600");
    const reload = await sample("document.querySelectorAll('.dsc-popover [role=radio]')[1].focus(); document.querySelectorAll('.dsc-popover [role=radio]')[1].click(); setTimeout(() => { window.__reloadProbe = { status: window.__modelState.status, refreshing: document.querySelector('.dsc-popover').textContent.includes('正在刷新模型列表') }; }, 650);", 1500);
    const probe = await page.evaluate('window.__reloadProbe');
    check('after a switch the host reloads the model list in the background (simulated: status=loading while the list is still there)', probe && probe.status === 'loading', probe);
    check('…the panel shows no “正在刷新模型列表…” row and keeps its height on every frame (the real cause of the shake)', probe && probe.refreshing === false && rigid(reload) && reload.popHeight.min === reload.popHeight.max && reload.popWidth === 0, { probe, popTop: reload.popTop, popHeight: reload.popHeight });
    await page.evaluate('window.__modelSelectReload = 0');
    // 切到没有档位的模型（换 provider 页签 → Qwen3 8B：模型列变窄、底部滑杆整块消失）——
    // 面板变矮时底边每一帧都仍贴着触发器，宽度与左沿不随内容变。
    await openPanel();
    const shrink = await sample("document.querySelectorAll('.dsc-popover [role=option]')[2].click(); setTimeout(() => { const row = document.querySelector('.dsc-popover [role=radio]'); row.focus(); row.click(); }, 100);");
    check('switching to a model without effort levels shrinks the panel; its bottom edge stays on the trigger every frame, width and left edge unchanged', shrink.popHeight.max > shrink.popHeight.min + 20 && shrink.popLeft === 0 && shrink.popWidth === 0 && shrink.gapError === 0 && shrink.edgeOffset === 0 && shrink.dimFrames === 0 && shrink.nativeDisabled === 0 && shrink.focus[shrink.focus.length - 1] === 'row', shrink);

    // composer 整体平移（窗口缩放、侧栏开合把卡片挪走）：浮层要跟着触发器走，到右沿的距离不变。
    await openPanel();
    const follow = await sample("document.getElementById('model').style.left = '124px';", 400);
    check('composer translating horizontally → open panel follows the trigger, keeping its distance to the right edge', Math.abs(follow.end.trigRight - 50) <= 1 && Math.abs(follow.end.popLeft - follow.end.trigRight) <= 1 && follow.edgeOffset === 0 && follow.gapError === 0 && follow.popWidth === 0, follow);

    // ---- 高速档滑杆（ZCode composer-thought-slider）----
    // GLM FlashX / Highspeed：填充条在所有档位都是 blue-500（#3b82f6）；只有最高档叠 blue-500 → purple-500
    // （#a855f7，oklab）渐变层。起点必须是字面值 blue-500——用 DSH 的 brand 变量会发黑（用户反馈）。
    const BLUE = 'rgb(59, 130, 246)';
    const PURPLE = 'rgb(168, 85, 247)';
    const GREEN = 'rgb(34, 197, 94)';
    const sliderLook = () => page.evaluate(`(() => {
      const fill = document.querySelector('.dsc-popover .dsc-slider-fill');
      const before = getComputedStyle(fill, '::before');
      return { base: getComputedStyle(fill).backgroundColor, highspeed: fill.dataset.highspeed, max: fill.dataset.max, opacity: before.opacity, image: before.backgroundImage };
    })()`);
    const gradient = (image, from, to) => /^linear-gradient\(90deg in oklab, /.test(image) && image.indexOf(from) >= 0 && image.indexOf(to) > image.indexOf(from);
    await page.evaluate('window.__modelSelectDelay = 0');
    await openPanel(FLASHX);
    const atMax = await sliderLook();
    check('highspeed model at max: blue→purple gradient layer (oklab) over a blue fill', atMax.base === BLUE && atMax.highspeed === 'true' && atMax.max === 'true' && atMax.opacity === '1' && gradient(atMax.image, BLUE, PURPLE) && atMax.image.indexOf(GREEN) < 0, atMax);
    await page.evaluate("window.__h.pressRange('.dsc-popover .dsc-slider-range', 3)");
    await sleep(300);
    const belowMax = await sliderLook();
    check('highspeed model below max: solid blue-500 fill, gradient layer hidden', belowMax.base === BLUE && belowMax.highspeed === 'true' && belowMax.max === undefined && belowMax.opacity === '0', belowMax);
    await page.evaluate("window.__h.pressRange('.dsc-popover .dsc-slider-range', 1)");
    await sleep(300);
    const low = await sliderLook();
    check('highspeed model two levels down: still blue-500', low.base === BLUE && low.highspeed === 'true' && low.opacity === '0', low);
    // 普通模型不变：非最高档绿底、无 highspeed 标记。
    await openPanel();
    await page.evaluate("window.__h.pressRange('.dsc-popover .dsc-slider-range', 2)");
    await sleep(300);
    const plain = await sliderLook();
    check('regular model keeps its green fill below max (unchanged)', plain.base === GREEN && plain.highspeed === undefined && plain.opacity === '0', plain);

    // ---- 最高档流光粒子垂直几何与 reduced-motion ----
    // 轨道高 14px（y=0..14，中线 y=7）：粒子中心必须围绕中线上下对称分布，且上下不越界裁切；
    // 三层粒子（dust / mote / streak）齐全；prefers-reduced-motion 下整层隐藏。
    const particleGeo = async (modelSpec) => {
      await openPanel(modelSpec);
      return page.evaluate(`(() => {
        for (const a of document.getAnimations()) { a.pause(); a.currentTime = 1200; }
        const track = document.querySelector('.dsc-popover .dsc-slider-track');
        const tr = track.getBoundingClientRect();
        const dots = Array.from(document.querySelectorAll('.dsc-popover .dsc-slider-dot'));
        const kinds = Array.from(new Set(dots.map((el) => el.dataset.kind))).sort();
        const rels = dots.map((el) => {
          const r = el.getBoundingClientRect();
          return {
            relY: (r.top + r.height / 2) - (tr.top + tr.height / 2),
            top: r.top - tr.top,
            bottom: r.bottom - tr.top,
          };
        });
        const avgRelY = rels.reduce((s, x) => s + x.relY, 0) / (rels.length || 1);
        return {
          count: dots.length,
          trackHeight: tr.height,
          kinds,
          avgRelY: Math.round(avgRelY * 100) / 100,
          minTop: Math.round(Math.min(...rels.map((x) => x.top)) * 100) / 100,
          maxBot: Math.round(Math.max(...rels.map((x) => x.bottom)) * 100) / 100,
        };
      })()`);
    };
    const regGeo = await particleGeo(GLM);
    check(
      'max slider particles (regular): 16 layered particles centered on the 14px track midline with top/bottom margin',
      regGeo.count === 16 && regGeo.trackHeight === 14 && Math.abs(regGeo.avgRelY) <= 0.5 && regGeo.minTop >= 1 && regGeo.maxBot <= 13 && regGeo.kinds.join() === 'dust,mote,streak',
      regGeo,
    );
    const hsGeo = await particleGeo(FLASHX);
    check(
      'max slider particles (highspeed): 32 layered particles centered on the 14px track midline without bottom clipping',
      hsGeo.count === 32 && hsGeo.trackHeight === 14 && Math.abs(hsGeo.avgRelY) <= 0.5 && hsGeo.minTop >= 1 && hsGeo.maxBot <= 13 && hsGeo.kinds.join() === 'dust,mote,streak',
      hsGeo,
    );
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const reducedDisplay = await page.evaluate("getComputedStyle(document.querySelector('.dsc-popover .dsc-slider-bubbles')).display");
    await page.send('Emulation.setEmulatedMedia', { features: [] });
    check('prefers-reduced-motion hides the max slider particle layer', reducedDisplay === 'none', reducedDisplay);

    // ---- 团队协作开关：走真实接线（apply → ctx.inject(['remote', 'remote.agentTeams']) → 模型座位 → ModelSeat）----
    // 回归点：开关曾经只看投影就画、onTeamToggle 却从来没人传——点击即同步抛错，teamPending 永远不复位
    // （「不管智能体团队协作是开还是关，只要一点开关就卡死」）。测试台不再替座位塞空的 onTeamToggle：接线一断，
    // 下面第一条（开关在）就现形。开关的状态读 agentTeam 投影；提交走 remote.agentTeams.setEnabled(当前会话, 开/关)。
    const SW = '.dsc-popover .dsc-switch';
    const teamSwitch = () => page.evaluate(`(() => {
      const el = document.querySelector('${SW}');
      const alert = document.querySelector('.dsc-popover .dsc-modelpop-error[role=alert]');
      return {
        drawn: Boolean(el),
        checked: el ? el.getAttribute('aria-checked') : null,
        disabled: el ? el.getAttribute('aria-disabled') : null,
        pending: el ? el.getAttribute('data-pending') : null,
        label: el ? el.getAttribute('aria-label') : null,
        error: alert ? alert.textContent : null,
        dialogs: document.querySelectorAll('[role=dialog]').length,
        calls: window.__h.calls.team.slice(),
      };
    })()`);
    const clickSwitch = () => page.evaluate(`(() => { const el = document.querySelector('${SW}'); if (!el) return false; el.click(); return true; })()`);
    // 空闲态：画着、没有 data-pending、没有 aria-disabled。
    const idle = (s) => s.drawn && s.pending === null && s.disabled === null;

    await page.evaluate("window.__h.model({ provider: 'deepseek-official', model: 'glm-5.4', reasoningEffort: 'max' }); window.__h.mount('model')");
    await sleep(150);
    await page.evaluate("document.querySelector('#model .dsc-modeltrigger').focus(); document.querySelector('#model .dsc-modeltrigger').click()");
    await sleep(350);
    let s = await teamSwitch();
    check('team switch is wired through apply (remote.agentTeams): drawn while the projection is off, idle', idle(s) && s.checked === 'false' && s.label === '启用智能体团队协作' && s.calls.length === 0, s);

    // M1 投影是关、点一下：调用的是 (当前会话 id, true)；投影翻转后开关跟上。
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('click on the off switch calls remote.agentTeams.setEnabled(currentSession, true)', JSON.stringify(s.calls) === JSON.stringify([['s1', true]]) && idle(s) && s.checked === 'false', s);
    await page.evaluate("window.__h.set({ agentTeam: { enabled: true } })");
    await sleep(80);
    s = await teamSwitch();
    check('…once the projection flips: aria-checked="true", data-pending gone, no aria-disabled', idle(s) && s.checked === 'true', s);

    // M2 再点一下：false。直接切换，不弹「确认关闭」的对话框。
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('click again calls setEnabled(s1, false) — a direct toggle, no confirmation dialog', JSON.stringify(s.calls.slice(-1)) === JSON.stringify([['s1', false]]) && s.dialogs === 1 && idle(s), s);
    await page.evaluate("window.__h.set({ agentTeam: { enabled: false } })");
    await sleep(80);

    // M3 宿主失败返回（RemoteResult：{ ok:false, error }，不 reject）→ 原因常驻面板，pending 复位。
    await page.evaluate("window.__h.team.respond({ result: { ok: false, error: { code: 'team/persistence', message: 'session log is not writable' } } })");
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('setEnabled → { ok:false, error.message }: the reason shows in the panel and pending is cleared', s.error === 'session log is not writable' && idle(s) && s.checked === 'false', s);

    // M4 setEnabled reject → 同上。
    await page.evaluate("window.__h.team.respond({ reject: new Error('connection closed') })");
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('setEnabled rejects: its message shows in the panel and pending is cleared', s.error === 'connection closed' && idle(s), s);

    // M5 setEnabled 同步抛错——这次的 bug 就是它：点一下之后 pending 必须复位，开关还能再点。
    await page.evaluate(`window.__h.team.respond({ throw: new TypeError("Cannot read properties of undefined (reading 'setEnabled')") })`);
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('setEnabled throws synchronously: pending is cleared and the reason shows (the original “click → frozen” bug)', idle(s) && s.error === "Cannot read properties of undefined (reading 'setEnabled')", s);
    await clickSwitch();
    await sleep(80);
    const again = await teamSwitch();
    check('…and the switch still answers the next click (setEnabled called again, still idle)', again.calls.length === s.calls.length + 1 && idle(again), again.calls);

    // M6 失败但宿主没给原因 → 词典兜底（中 / 英）。
    await page.evaluate("window.__h.team.respond({ result: { ok: false } })");
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('a failure without a reason falls back to the dictionary copy (zh)', s.error === '无法保存智能体团队协作设置，请重试' && idle(s), s);
    await page.evaluate("window.__h.lang = 'en'");
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('en: the fallback copy and the switch label read English', s.error === 'Could not save the agent team setting. Try again.' && s.label === 'Enable agent team collaboration' && idle(s), s);
    await page.evaluate("window.__h.lang = 'zh'; window.__h.team.respond(null)");

    // M7 之后一次成功：错误清掉。
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('a later successful toggle clears the error', s.error === null && idle(s) && s.label === '启用智能体团队协作', s);

    // M8 在途：点击后开关是 aria-disabled + data-pending="true"，这时再点不重复调用——同一个任务里连点三下也只调一次
    // （守卫靠在途闩，不赌 React 什么时候提交：提交排在微任务里，闭包要等它跑完才换）。放行后复位。
    await page.evaluate("window.__h.team.respond({ hold: true, then: { result: { ok: true } } })");
    const before = (await teamSwitch()).calls.length;
    await page.evaluate(`(() => { const el = document.querySelector('${SW}'); el.click(); el.click(); el.click(); })()`);
    await sleep(80);
    s = await teamSwitch();
    check('while setEnabled is in flight: aria-disabled + data-pending="true"; three clicks in one task still call it once, with the value opposite to the projection', s.pending === 'true' && s.disabled === 'true' && s.calls.length === before + 1 && s.calls.slice(-1)[0][1] === (s.checked === 'true' ? false : true), s);
    await clickSwitch();
    await sleep(80);
    s = await teamSwitch();
    check('…another click while still in flight does not call setEnabled again', s.pending === 'true' && s.disabled === 'true' && s.calls.length === before + 1, s.calls.length);
    await page.evaluate('window.__h.team.release()');
    await sleep(80);
    s = await teamSwitch();
    check('…release → pending cleared, switch enabled again', idle(s), s);
    await page.evaluate('window.__h.team.respond(null)');

    // M9 服务撤离：接线清空 → 开关消失，面板不重挂、其余照常；服务回来 → 开关回来。
    const withdrawn = await page.evaluate("(() => { window.__teamPanel = document.querySelector('.dsc-popover'); return window.__h.withdraw('remote.agentTeams'); })()");
    await sleep(80);
    s = await teamSwitch();
    const panelKept = await page.evaluate("document.querySelector('.dsc-popover') === window.__teamPanel && Boolean(document.querySelector('.dsc-popover .dsc-slider'))");
    check('remote.agentTeams withdrawn → the switch is not drawn; the same panel stays open, slider included', withdrawn === true && !s.drawn && panelKept, { withdrawn, drawn: s.drawn, panelKept });
    await page.evaluate("window.__h.provide('remote.agentTeams')");
    await sleep(80);
    s = await teamSwitch();
    check('…back → the switch is back in the same panel, idle', idle(s) && s.checked === 'false' && (await page.evaluate("document.querySelector('.dsc-popover') === window.__teamPanel")), s);

    // M10 投影缺席 → 不画（原有行为不变）。
    await page.evaluate('window.__h.set({ agentTeam: undefined })');
    await sleep(80);
    s = await teamSwitch();
    check('no agentTeam projection → no switch (unchanged)', !s.drawn, s);
    await page.evaluate("window.__h.set({ agentTeam: { enabled: false } })");
  } finally {
    await finish(page, 'model');
  }
  // M11 宿主上从一开始就没有 remote.agentTeams（#noteams）：投影在场也不画开关，模型面板照常；服务晚到 → 开关出现且是通的。
  const bare = await open('noteams');
  try {
    await bare.evaluate("window.__h.mount('model')");
    await sleep(100);
    await bare.evaluate("document.querySelector('#model .dsc-modeltrigger').focus(); document.querySelector('#model .dsc-modeltrigger').click()");
    await sleep(350);
    const panel = await bare.evaluate("(() => ({ team: Boolean(document.querySelector('.dsc-popover .dsc-switch')), row: Boolean(document.querySelector('.dsc-popover .dsc-teamrow')), slider: Boolean(document.querySelector('.dsc-popover .dsc-slider')), rows: document.querySelectorAll('.dsc-popover [role=radio]').length }))()");
    check('host without remote.agentTeams: no team switch even though the projection is there; the model panel works as usual', panel.team === false && panel.row === false && panel.slider === true && panel.rows === 2, panel);
    await bare.evaluate("window.__h.provide('remote.agentTeams')");
    await sleep(80);
    const late = await bare.evaluate("(() => { const el = document.querySelector('.dsc-popover .dsc-switch'); return el ? { checked: el.getAttribute('aria-checked'), disabled: el.getAttribute('aria-disabled') } : null; })()");
    check('…the service arriving later lights the switch in the open panel', late !== null && late.checked === 'false' && late.disabled === null, late);
    await bare.evaluate("document.querySelector('.dsc-popover .dsc-switch').click()");
    await sleep(80);
    const first = await bare.evaluate('window.__h.calls.team');
    check('…and it is live: a click reaches setEnabled(s1, true)', JSON.stringify(first) === JSON.stringify([['s1', true]]), first);
  } finally {
    await finish(bare, 'model without agentTeams');
  }
  process.exit(summary());
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
