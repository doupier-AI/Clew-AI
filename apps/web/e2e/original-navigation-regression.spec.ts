import { expect, test } from '@playwright/test';
import { pairAndOpen, apiJson } from './helpers';
import type { ResearchNodeView } from '@clew/capture-contracts';

test('smooth turn and chapter navigation tracks actual reading geometry', async ({page}, info) => {
  await page.setViewportSize({width:1440,height:900});
  await page.emulateMedia({reducedMotion:'no-preference'});
  await pairAndOpen(page,'/research/new');
  for (const prompt of ['第一份长文','第二份长文']) {
    await page.getByLabel('输入消息').fill(prompt);
    await page.getByRole('button',{name:'发送',exact:true}).click();
    await expect(page.getByRole('button',{name:'重新生成',exact:true})).toHaveCount(prompt.startsWith('第一') ? 1 : 2);
  }
  const id=new URL(page.url()).pathname.split('/').at(-1)!;
  const view=await apiJson<ResearchNodeView>(page,'/v1/research-nodes/'+id);
  const answers=view.messages.filter(m=>m.role==='assistant');
  const turns=page.locator('.turn-rail__tick');
  const chapters=page.getByRole('navigation',{name:'章节导航'});
  for (const index of [0,1,0]) {
    await turns.nth(index).click();
    try {
      await expect(chapters).toHaveAttribute('data-chapter-message-id',answers[index]!.id);
    } catch(error) {
      const geometry=await page.evaluate(()=>{
        const box=document.querySelector('.direct-chat__messages')!.getBoundingClientRect();
        return {scroller:{top:box.top,bottom:box.bottom,scroll:document.querySelector('.direct-chat__messages')!.scrollTop},
          articles:[...document.querySelectorAll('.direct-chat__messages > article')].map(el=>({id:el.getAttribute('data-message-id'),top:el.getBoundingClientRect().top})),
          activeElement:document.activeElement?.getAttribute('data-message-id'),
          rightGroup:document.querySelector('.slice-rail')?.getAttribute('data-chapter-message-id'),
          leftCurrent:document.querySelector('.turn-rail__tick[aria-current]')?.getAttribute('aria-label')};
      });
      console.log(JSON.stringify({index,answers:answers.map(a=>a.id),geometry}));
      throw error;
    }
    await chapters.getByRole('button',{name:'长文第2节',exact:true}).click();
    const heading=page.locator('.direct-message--assistant').nth(index).getByRole('heading',{name:'长文第2节',exact:true});
    await expect(heading).toBeFocused();
    await expect.poll(()=>heading.evaluate(el=>{
      const bounds=document.querySelector('.direct-chat__messages')!.getBoundingClientRect();
      const top=el.getBoundingClientRect().top;
      return top >= bounds.top && top < bounds.bottom;
    })).toBe(true);
    await expect(turns.nth(index)).toHaveAttribute('aria-current','location');
    await expect(chapters.getByRole('button',{name:'长文第2节',exact:true})).toHaveAttribute('aria-current','location');
  }
  await page.screenshot({path:info.outputPath('independent-smooth.png')});
});

test('changing directory source retains the currently read answer when chapter counts differ', async ({page}, info) => {
  await page.setViewportSize({width:1440,height:900});
  await page.emulateMedia({reducedMotion:'reduce'});
  let firstId='';
  await page.route('**/v1/research-nodes/*',async route=>{
    if(route.request().method()!=='GET') return route.continue();
    const response=await route.fetch();
    const view: ResearchNodeView=await response.json();
    const first=view.messages?.find((m)=>m.role==='assistant');
    if(first && view.chapters?.[first.id]?.source==='ai') {
      firstId=first.id;
      view.chapters[first.id].chapters=view.chapters[first.id].chapters.slice(0,2);
    }
    await route.fulfill({response,json:view});
  });
  await pairAndOpen(page,'/research/new');
  for (const [i,prompt] of ['第一份长文','第二份长文'].entries()) {
    await page.getByLabel('输入消息').fill(prompt);
    await page.getByRole('button',{name:'发送',exact:true}).click();
    await expect(page.getByRole('button',{name:'重新生成',exact:true})).toHaveCount(i+1);
  }
  const chapters=page.getByRole('navigation',{name:'章节导航'});
  await page.locator('.turn-rail__tick').first().click();
  await expect(chapters).toHaveAttribute('data-chapter-message-id',firstId);
  await chapters.getByRole('button',{name:'长文第3节',exact:true}).click();
  await expect(page.locator('.direct-message--assistant').first().getByRole('heading',{name:'长文第3节',exact:true})).toBeFocused();
  await expect(chapters.getByRole('button',{name:'查看 AI 目录',exact:true})).toBeVisible();
  await chapters.getByRole('button',{name:'查看 AI 目录',exact:true}).click();
  await page.screenshot({path:info.outputPath('source-switch.png')});
  const result=await page.evaluate(()=>({activeGroup:document.querySelector('.slice-rail')?.getAttribute('data-chapter-message-id'), headings:[...document.querySelectorAll('.slice-rail__tick')].map(el=>({name:el.getAttribute('aria-label'),current:el.getAttribute('aria-current')})), scroll:document.querySelector('.direct-chat__messages')?.scrollTop}));
  console.log(JSON.stringify({firstId,result}));
  await expect(chapters).toHaveAttribute('data-chapter-message-id',firstId);
  await expect(chapters.getByRole('button',{name:'第2章',exact:true})).toHaveAttribute('aria-current','location');
});
