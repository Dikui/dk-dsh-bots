// Session isolation regression: real plugin, Chrome and SQLite; simulated host slots and model only.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {apply} from '../index.js'
const require=createRequire(import.meta.url)
const {chromium}=require('playwright')
test('Bot navigation, drafts and history never use DSH sessions [medium regression]',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bot-window-')), routes=new Map(), cleanup=[],errors=[]
 t.after(()=>{cleanup.reverse().forEach(f=>f());rmSync(dir,{recursive:true})})
 const services={profileContext:{dir},agentDefaultModel:{currentSelection:()=>({provider:'test',model:'echo'})},llm:{async *stream({messages}){
   yield {type:'text-delta',text:'Answer: '+messages.at(-1).content[0].text}
   yield {type:'finish',reason:{kind:'stop'}}
 }}}
 apply({get:k=>services[k],effect(fn){const d=fn();if(typeof d==='function')cleanup.push(d)},connection:{fetch:{register(r){routes.set(r.path,r.fetch)}}}})
 const create=routes.get('/api/dk-dsh-bots/probe/create-bot')
 const {bot:writer}=await (await create(new Request('https://isolated.test/',{method:'POST',body:JSON.stringify({name:'Writer',role:'Private role'})}))).json()
 const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:900}});page.setDefaultTimeout(4000)
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',async route=>{
   const r=route.request(),path=new URL(r.url()).pathname
   if(path==='/')return route.fulfill({contentType:'text/html',body:'<input id="native" value="DSH draft"><div id="root"></div>'})
   if(!routes.has(path)){errors.push(path);return route.abort()}
   const res=await routes.get(path)(new Request(r.url(),{method:r.method(),headers:r.headers(),body:r.postData()??undefined}))
   await route.fulfill({status:res.status,contentType:'application/json',body:await res.text()})
 })
 async function mount(){
   await page.goto('https://isolated.test/')
   await page.evaluate(()=>{window.mods={};window.require=id=>mods[id];window.__ModuleLoader__={load:m=>window.plugin=m.factory(require)}})
   for(const id of ['scheduler','react','react-dom','react-dom/client']){
     const js=readFileSync(join(dirname(require.resolve(id.split('/')[0])),'cjs',id.replace('/','-')+'.production.js'),'utf8')
     await page.addScriptTag({content:`((exports)=>{${js}\n})(mods['${id}']={})`})
   }
   await page.addScriptTag({content:readFileSync(new URL('../client.js',import.meta.url),'utf8')})
   await page.evaluate(()=>{
     const entries={},h=mods.react.createElement
     plugin.apply({get:k=>{if(k!=='locale')throw Error('Unexpected host access: '+k)},slots:{inject:(k,f)=>f(),register:(o,c)=>{entries[o.name]=c}}})
     if(Object.keys(entries).sort().join()!=='shell.overlay,sidebar.footer.action')throw Error('Unexpected session integration')
     mods['react-dom/client'].createRoot(document.querySelector('#root')).render(h('div',{},h(entries['sidebar.footer.action']),h(entries['shell.overlay'])))
   })
 }
 await mount();await page.click('.bt-footer-pill')
 await t.test('Bot details can switch from Checks to every other tab [medium regression]',async()=>{
     await page.click('.bt-island')
     const drawer=page.locator('.bt-private-details')
     // Chrome exercises clicks but does not implement Electron's native window dragging.
     assert.equal(await drawer.evaluate(el=>getComputedStyle(el).webkitAppRegion),'no-drag')
     const tab=name=>drawer.getByRole('tab',{name,exact:true})
     for(const [name,content] of [['Board','Global board'],['Memory','No memories'],['Wiki','No knowledge pages']]){
       await tab('Checks').click()
       await drawer.getByText('Open diagnostics').waitFor()
       await tab(name).click()
       await drawer.getByText(content,{exact:true}).waitFor()
       assert.equal(await tab(name).getAttribute('aria-selected'),'true')
       assert.equal(await tab('Checks').getAttribute('aria-selected'),'false')
     }
     await page.click('.bt-island')
 })
 const input=page.locator('.bt-compose textarea')
 await input.fill('private conversation');await input.press('Enter')
 await page.getByText('Answer: private conversation',{exact:true}).waitFor()
 await page.locator('.bt-row').first().waitFor()
 assert.equal(await page.locator('.bt-row').first().innerText(),'Writer')
 assert.equal(await page.locator('.bt-tile').innerText(),'Main Bot')
 await input.fill('unsent');await page.locator('.bt-row').first().click();await input.fill('other bot')
 assert.equal(await page.locator('.bt-answer').count(),0)
 await page.click('.bt-tile');assert.equal(await input.inputValue(),'unsent')
  assert.equal(await page.locator('.bt-threads select').count(),0)
  await page.click('.bt-history')
  await page.locator('summary').filter({hasText:'private conversation'}).waitFor()
  await page.fill('input[type=search]','private')
  await page.locator('summary').first().click()
  await page.locator('details[open]').getByText('Answer: private conversation').waitFor()
  await page.keyboard.press('Escape')
   await page.click('.bt-island');await page.locator('.bt-private-details').waitFor()
   await t.test('Dragging either docked border widens its pane without moving the opposite border',async()=>{
     const widths=()=>page.locator('.bt-side,.bt-private-details').evaluateAll(nodes=>nodes.map(n=>n.offsetWidth))
     const [left,right]=await widths()
     for(const [x,dx] of [[left,80],[1440-right,-60]]){
       await page.mouse.move(x,450);await page.mouse.down()
       await page.mouse.move(x+dx,450,{steps:4});await page.mouse.up()
     }
     assert.deepEqual(await widths(),[left+80,right+60])
     await page.getByRole('separator').last().press('ArrowRight')
     assert.deepEqual(await widths(),[left+80,right+44])
     await page.setViewportSize({width:1101,height:900})
     await page.waitForFunction(()=>document.querySelector('.bt-chat').offsetWidth>=400)
     await page.setViewportSize({width:720,height:900})
     await page.locator('.bt-divider').first().waitFor({state:'detached'})
     await page.setViewportSize({width:1440,height:900})
     await page.locator('.bt-divider').nth(1).waitFor()
     assert.deepEqual(await widths(),[left+80,right+44])
   })
   await t.test('Both panes snap during drag, reverse before release and remember the expanded width',async()=>{
     const rail=page.locator('.bt-side.is-rail'),details=page.locator('.bt-private-details')
     for(const right of [false,true]){
       const pane=right?details:page.locator('.bt-side')
       const {x,width}=await pane.boundingBox(),edge=right?x:x+width,close=right?1220:140
       await page.mouse.move(edge,450);await page.mouse.down()
       await page.mouse.move(close,450,{steps:5})
       await (right?details:rail).waitFor({state:right?'hidden':'visible'})
       await page.mouse.move(edge,450,{steps:5})
       await (right?details:rail).waitFor({state:right?'visible':'hidden'})
       assert.equal((await pane.boundingBox()).width,width)
       await page.mouse.move(close,450,{steps:5});await page.mouse.up()
       if(right)await details.waitFor({state:'detached'})
       await page.click(right?'.bt-island':'.bt-side.is-rail > button:first-child')
       await pane.waitFor()
       assert.equal((await pane.boundingBox()).width,width)
     }
   })
   await page.click('.bt-island');assert.equal(await page.locator('.bt-private-details').count(),0)
  const click = name => page.getByRole('button',{name,exact:true}).first().click()
  await click('Global board');await click('+ New task')
  await page.fill('.bt-dialog input','Review weekly report')
  await page.selectOption('select[name=assignee]',writer.id);await click('Create')
  await page.locator('.bt-board-task').getByText('Review weekly report',{exact:true}).waitFor()
  await page.locator('.bt-side-nav .bt-unread').waitFor({timeout:9000})
  if(process.env.BOT_SCREEN)await page.screenshot({path:process.env.BOT_SCREEN+'/board.png'})
  await page.click('[title="Inbox"]');await click('View details');await click('Approve')
  await page.locator('.bt-side-nav .bt-unread').waitFor({state:'detached'})
  await click('Back to chat');assert.equal(await input.inputValue(),'unsent')
 if(process.env.BOT_SCREEN)await page.screenshot({path:process.env.BOT_SCREEN+'/desktop.png'})
 await page.click('.bt-exit-pill');assert.equal(await page.locator('#native').inputValue(),'DSH draft');assert.equal(await page.locator('.bt-window').count(),0)
 await page.setViewportSize({width:390,height:844});await page.emulateMedia({colorScheme:'dark'})
  await mount();await page.click('.bt-footer-pill');await page.locator('.bt-answer').waitFor()
 if(process.env.BOT_SCREEN)await page.screenshot({path:process.env.BOT_SCREEN+'/mobile.png'})
 await page.keyboard.press('Escape');await page.locator('.bt-footer-pill').waitFor();assert.deepEqual(errors,[])
})
