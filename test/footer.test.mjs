// medium regression: 2026-12-14 report: Bot footer ignores mouse clicks across animation frames.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
const require=createRequire(import.meta.url)
const {chromium}=require('playwright')
const source=readFileSync(new URL('../client.js',import.meta.url),'utf8')
test('Bot footer enters Bot mode across avatar redraws', {timeout:30000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true})
 try {
 const page=await browser.newPage(); page.setDefaultTimeout(3000)
 page.on('pageerror',e=>console.error(e.message))
 await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'}))
 await page.goto('https://footer.test/')
 await page.evaluate(()=>{window.mods={};window.require=id=>mods[id];window.__ModuleLoader__={load:m=>window.plugin=m.factory(require)}})
 for(const id of ['scheduler','react','react-dom','react-dom/client']){
 const pkg=id.split('/')[0], name=id.replace('/','-')
 const js=readFileSync(join(dirname(require.resolve(pkg)),'cjs',name+'.production.js'),'utf8')
 await page.addScriptTag({content:`((exports)=>{${js}\n})(mods['${id}']={})`})
 }
 await page.addScriptTag({content:source})
 // Substitute only host slot registry and service boundary, not the plugin or React.
 await page.evaluate(()=>{const React=mods.react,root=mods['react-dom/client'].createRoot(document.querySelector('#root'))
 window.reset=wide=>{mods['react-dom'].flushSync(()=>root.render(null));localStorage.clear();const entries=window.entries={};plugin.apply({get:()=>undefined,slots:{inject:(k,f)=>f(),register:(o,c)=>{entries[o.name]=c;return ()=>delete entries[o.name]}}});root.render(React.createElement(entries['sidebar.footer.action'],{wide}))}
 window.addEventListener('pointerdown',e=>window.pressed=e.target,true)
 })
 const results=[]
 for(const wide of [true,false])for(const method of ['keyboard','padding','avatar','avatar','avatar','avatar','avatar']){
 await page.evaluate(w=>reset(w),wide)
 const button=page.locator('.bt-footer-pill'); await button.locator('svg path').first().waitFor({state:'attached'})
 const {x,y,width,height}=await button.boundingBox()
 if(method==='keyboard'){await button.focus();await page.keyboard.press('Enter')}
 else {await page.mouse.move(method==='padding'?x+3:x+width/2,y+height/2);await page.mouse.down();await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));await page.mouse.up()}
 const result=await page.evaluate(key=>({target:key?'keyboard':window.pressed?.tagName,entered:localStorage.getItem('dk-dsh-bots:mode')==='bot'&&!!entries['shell.overlay']&&!entries['main.conversation']&&!entries.sidebar}),method==='keyboard')
 results.push({wide,method,...result})
 }
 console.table(results);assert.equal(results.filter(r=>r.entered).length,results.length)
 }finally{await browser.close()}
})
