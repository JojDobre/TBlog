/**
 * 039 — Doplnenie chýbajúcich nastavení a pozícií bannerov
 *
 * Seedy 002/003 vkladali predvolené riadky len do prázdnych tabuliek. Migrácie
 * 020/026/029 ich však naplnili skôr, takže nová inštalácia ostala neúplná.
 * Tu sa každý riadok dopĺňa samostatne a len ak chýba.
 */

const SETTINGS = [
  ['site_title', 'Kukni.Tech', 'string', 'Názov webu', 'general', 10],
  [
    'site_description',
    'Nezávislý tech magazín — novinky, recenzie a rebríčky zo sveta technológií.',
    'string',
    'Popis webu (meta description)',
    'general',
    20,
  ],
  ['site_logo_media_id', null, 'int', 'Logo (ID média)', 'general', 30],
  ['site_favicon_media_id', null, 'int', 'Favicon (ID média)', 'general', 40],
  ['articles_per_page', '12', 'int', 'Článkov na stránku (listing)', 'pagination', 10],
  ['comments_per_page', '20', 'int', 'Komentárov na stránku', 'pagination', 20],
  ['auto_related_count', '4', 'int', 'Počet súvisiacich článkov', 'articles', 10],
  ['editors_pick_article_id', null, 'int', "Editor's pick na úvode (ID článku)", 'articles', 20],
  ['og_default_image_media_id', null, 'int', 'Predvolený obrázok pre zdieľanie', 'seo', 10],
  ['analytics_html', '', 'string', 'Google Analytics / iný tracking HTML', 'seo', 20],
  ['theme_default', 'dark', 'string', 'Predvolená téma (light / dark / auto)', 'appearance', 10],
];

const POSITIONS = [
  ['article_top', 'Článok — vrch', 'Banner nad obsahom článku.', '728x90'],
  ['article_sidebar', 'Článok — bočný panel', 'Postranný banner v článku.', '300x600'],
  ['article_bottom', 'Článok — pod obsahom', 'Banner pod obsahom, pred komentármi.', '728x90'],
  ['category_top', 'Kategória — vrch', 'Banner na začiatku stránky kategórie.', '728x90'],
  ['ranking_top', 'Rebríček — vrch', 'Banner na stránke rebríčka.', '728x90'],
  ['page_top', 'Statická stránka — vrch', 'Banner na statických stránkach.', '728x90'],
];

exports.up = async function (knex) {
  for (const [key, value, type, label, group, order] of SETTINGS) {
    if (await knex('settings').where('key', key).first()) continue;
    await knex('settings').insert({
      key,
      value,
      value_type: type,
      label,
      field_group: group,
      display_order: order,
    });
  }

  for (const [key, label, description, size] of POSITIONS) {
    if (await knex('banner_positions').where('key', key).first()) continue;
    await knex('banner_positions').insert({ key, label, description, recommended_size: size });
  }

  // Tieto nastavenia doteraz nič nerobili. Teraz už účinkujú, preto pôvodné
  // (nikým nezmenené) hodnoty nahradíme tak, aby web vyzeral rovnako ako predtým.
  const resetDefault = (key, oldValue, newValue) =>
    knex('settings').where({ key, value: oldValue }).update({ value: newValue });

  await resetDefault('accent_color', '#60a5fa', '');
  await resetDefault('theme_default', 'auto', 'dark');
  await resetDefault('site_footer_text', '© 2026 Bytezone. Všetky práva vyhradené.', '');
  await resetDefault(
    'site_description',
    'Tech blog so zameraním na recenzie technológií.',
    'Nezávislý tech magazín — novinky, recenzie a rebríčky zo sveta technológií.'
  );
};

// Zámerne prázdne: nevieme rozlíšiť doplnené riadky od tých, ktoré už upravil admin.
exports.down = async function () {};
