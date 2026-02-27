#!/usr/bin/env python3
"""
Inject CSS + JS into all HTML pages so that:
  1. CSS immediately hides .microsite-dropdown (PDF language selector)
  2. JS runs AFTER React hydration to extract links from the React-rendered
     (hidden) dropdown and build a static visible list
     Same for audio accordion items.

This solves the React hydration problem: React reads RSC payload and re-renders
the dropdown, overwriting any static HTML changes. Our JS runs post-hydration
and creates new DOM nodes OUTSIDE React's virtual DOM.

For iheard: if there are no PDF dropdowns or audio accordions, the injected
JS will simply find no matching elements and be a no-op. Safe to include.
"""

import os, re, sys

DIST = os.path.join(os.path.dirname(__file__), 'dist')

CSS_SNIPPET = (
    '<style id="iheard-static">'
    '.microsite-dropdown{display:none!important}'
    '</style>'
)

JS_SNIPPET = r"""<script>
(function(){
  function buildStaticLists(){
    // ── PDF dropdowns ──────────────────────────────────────────────────────────
    document.querySelectorAll('.microsite-dropdown').forEach(function(d){
      if(d.nextElementSibling&&d.nextElementSibling.dataset.ccaPdfs)return;
      var links=Array.from(d.querySelectorAll('a[href*="/assets/pdf/"]'));
      if(!links.length)return;
      var wrap=document.createElement('div');
      wrap.dataset.ccaPdfs='1';
      wrap.style.cssText='margin:2rem 0;padding:1.5rem;background:#f5f7fa;border-left:4px solid #0f1e64;border-radius:0 4px 4px 0';
      var h3=document.createElement('h3');
      h3.textContent='Download in your language';
      h3.style.cssText='font-size:1rem;font-weight:700;color:#0f1e64;margin:0 0 1rem';
      wrap.appendChild(h3);
      var ul=document.createElement('ul');
      ul.style.cssText='list-style:none;margin:0;padding:0';
      links.forEach(function(a){
        var li=document.createElement('li');
        li.style.cssText='border-bottom:1px solid #e7eaee';
        var href=a.getAttribute('href')||'';
        if(href&&!href.endsWith('.pdf'))href=href+'.pdf';
        var na=document.createElement('a');
        na.href=href;
        na.textContent=a.textContent.trim();
        na.style.cssText='display:block;padding:0.6rem 0;color:#0f1e64;text-decoration:underline;font-size:0.95rem';
        li.appendChild(na);
        ul.appendChild(li);
      });
      wrap.appendChild(ul);
      d.parentNode.insertBefore(wrap,d.nextSibling);
    });
    // ── Audio accordion items ──────────────────────────────────────────────────
    document.querySelectorAll('.accordion__item').forEach(function(item){
      if(item.dataset.ccaAudio)return;
      var audios=Array.from(item.querySelectorAll('audio'));
      if(!audios.length)return;
      item.dataset.ccaAudio='1';
      var wrap=document.createElement('div');
      wrap.style.cssText='margin:2rem 0;padding:1.5rem;background:#f5f7fa;border-left:4px solid #0f1e64;border-radius:0 4px 4px 0';
      var h3=document.createElement('h3');
      h3.textContent='Listen to audio in your language';
      h3.style.cssText='font-size:1rem;font-weight:700;color:#0f1e64;margin:0 0 1rem';
      wrap.appendChild(h3);
      var ul=document.createElement('ul');
      ul.style.cssText='list-style:none;margin:0;padding:0';
      audios.forEach(function(audio){
        var src=audio.getAttribute('src')||(audio.querySelector('source')&&audio.querySelector('source').getAttribute('src'))||'';
        if(!src)return;
        var label='';
        var prev=audio.previousElementSibling;
        if(prev&&(prev.tagName==='P'||prev.tagName==='SPAN'))label=prev.textContent.trim();
        var li=document.createElement('li');
        li.style.cssText='padding:0.75rem 0;border-bottom:1px solid #e7eaee';
        if(label){
          var p=document.createElement('p');
          p.textContent=label;
          p.style.cssText='margin:0 0 0.4rem;font-size:0.9rem;color:#333;font-weight:600';
          li.appendChild(p);
        }
        var na=document.createElement('audio');
        na.setAttribute('controls','');
        na.setAttribute('src',src);
        na.style.cssText='width:100%;max-width:480px;display:block';
        li.appendChild(na);
        ul.appendChild(li);
      });
      wrap.appendChild(ul);
      item.parentNode.insertBefore(wrap,item.nextSibling);
      item.style.display='none';
    });
  }
  var tries=[100,300,700,1500,3000];
  var i=0;
  function attempt(){buildStaticLists();if(i<tries.length)setTimeout(attempt,tries[i++]);}
  if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',attempt);}else{attempt();}
})();
</script>"""


def inject_page(html_path):
    with open(html_path, 'r', encoding='utf-8') as f:
        html = f.read()

    # Skip if already injected
    if 'id="iheard-static"' in html:
        return False

    # Inject CSS before </head>
    if '</head>' in html:
        html = html.replace('</head>', CSS_SNIPPET + '</head>', 1)
    else:
        # Fallback: prepend CSS
        html = CSS_SNIPPET + html

    # Inject JS before </body>
    if '</body>' in html:
        html = html.replace('</body>', JS_SNIPPET + '</body>', 1)
    else:
        html = html + JS_SNIPPET

    with open(html_path, 'w', encoding='utf-8') as f:
        f.write(html)
    return True


def main():
    modified = 0
    skipped = 0
    for root, dirs, files in os.walk(DIST):
        # Skip _next and assets directories
        dirs[:] = [d for d in dirs if d not in ('_next', 'assets', 'fonts')]
        for fname in files:
            if fname != 'index.html':
                continue
            path = os.path.join(root, fname)
            result = inject_page(path)
            rel = os.path.relpath(path, DIST)
            if result:
                print(f'  ✓  {rel}')
                modified += 1
            else:
                print(f'  ·  {rel} (already done)')
                skipped += 1

    print(f'\n  → {modified} modified, {skipped} already done')


if __name__ == '__main__':
    main()
