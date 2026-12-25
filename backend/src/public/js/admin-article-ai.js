/**
 * AI návrhy v editore článku. Nič sa neuloží, kým redaktor nedá „Použiť“.
 */
(function () {
  'use strict';

  var btn = document.querySelector('[data-ai-suggest]');
  var form = document.querySelector('[data-article-form]');
  if (!btn || !form) return;

  var output = document.querySelector('[data-ai-output]');
  var FIELDS = [
    { key: 'seo_title', label: 'SEO titulok' },
    { key: 'seo_description', label: 'Meta popis' },
    { key: 'excerpt', label: 'Perex' },
  ];

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function row(label, text, apply) {
    var wrap = el('div', 'bz-ai-row');
    var body = el('div', 'bz-ai-row-body');
    body.appendChild(el('span', 'bz-art-field-label', label));
    body.appendChild(el('p', '', text));
    var use = el('button', 'bz-art-btn bz-art-btn-sm', 'Použiť');
    use.type = 'button';
    use.addEventListener('click', function () {
      apply();
      use.textContent = 'Použité';
      use.disabled = true;
    });
    wrap.appendChild(body);
    wrap.appendChild(use);
    return wrap;
  }

  function setField(name, value) {
    var input = form.querySelector('[name="' + name + '"]');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function show(data) {
    output.textContent = '';
    FIELDS.forEach(function (f) {
      if (!data[f.key]) return;
      output.appendChild(
        row(f.label, data[f.key], function () {
          setField(f.key, data[f.key]);
        })
      );
    });
    if (data.tags.length) {
      var names = data.tags.map(function (t) {
        return t.name;
      });
      output.appendChild(
        row('Tagy', names.join(', '), function () {
          data.tags.forEach(function (t) {
            var box = document.getElementById('tag_' + t.id);
            if (box) box.checked = true;
          });
        })
      );
    }
  }

  btn.addEventListener('click', async function () {
    var original = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = 'Čítam článok…';
    output.textContent = '';
    try {
      var res = await fetch('/admin/articles/ai-suggest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-csrf-token': form.querySelector('[name="_csrf"]').value,
        },
        body: JSON.stringify({
          title: form.querySelector('[name="title"]').value,
          content_json: form.querySelector('[data-content-json]').value,
        }),
      });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error);
      show(data);
    } catch (err) {
      output.textContent = '';
      output.appendChild(el('p', 'text-danger', err.message || 'Návrh sa nepodarilo vytvoriť.'));
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  });
})();
