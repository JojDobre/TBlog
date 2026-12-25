/**
 * 042 — Predvolená pätička odkazovala na /porovnania a /novinky, ktoré neexistujú
 *
 * /novinky → rubrika Aktuality, /porovnania sa vyhodí. Ak si medzitým niekto
 * vytvoril stránku s týmto slugom, odkaz ostáva.
 */

async function rewriteFooter(knex, change) {
  const row = await knex('settings').where('key', 'footer_sections').first();
  if (!row) return;
  let sections;
  try {
    sections = JSON.parse(row.value);
  } catch {
    return;
  }
  if (!Array.isArray(sections)) return;
  for (const section of sections) {
    if (Array.isArray(section.links)) section.links = section.links.map(change).filter(Boolean);
  }
  await knex('settings')
    .where('key', 'footer_sections')
    .update({ value: JSON.stringify(sections) });
}

exports.up = async function (knex) {
  const pages = await knex('pages').whereIn('slug', ['porovnania', 'novinky']).pluck('slug');
  await rewriteFooter(knex, (link) => {
    if (link.href === '/porovnania' && !pages.includes('porovnania')) return null;
    if (link.href === '/novinky' && !pages.includes('novinky')) {
      return { ...link, href: '/rubrika/aktuality' };
    }
    return link;
  });
};

exports.down = async function () {
  // Vracať nefunkčné odkazy nemá zmysel
};
