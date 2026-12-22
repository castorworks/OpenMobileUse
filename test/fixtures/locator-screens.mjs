import sharp from 'sharp';

const text = (x, y, value, size = 15, weight = 400, fill = 'currentColor') =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}">${value}</text>`;
const rect = (x, y, w, h, r, fill) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`;
const icon = (x, y, path, color = 'currentColor') =>
  `<path transform="translate(${x} ${y})" d="${path}" stroke="${color}" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" fill="none"/>`;
const search = 'M5 -2a7 7 0 1 1-14 0a7 7 0 1 1 14 0M3 3l7 7';
const target = (description, x, y, radius = 22) => ({
  description,
  bounds: [x - radius, y - radius, x + radius, y + radius]
    .map((v, i) => Math.round(1000 * v / (i % 2 ? 844 : 390))),
});

async function screen(name, dark, content, targets) {
  const ink = dark ? '#fafafa' : '#1c2430';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="780" height="1688" viewBox="0 0 390 844"
    font-family="Arial, sans-serif" color="${ink}" fill="${ink}">
    ${rect(0, 0, 390, 844, 0, dark ? '#15151c' : '#f5f7fb')}
    ${text(26, 26, '9:41', 14, 700)}
    ${icon(298, 19, 'M0 5v-2m4 2v-5m4 5v-8m4 8v-11M20 -2q7-7 14 0M23 1q4-4 8 0M27 4h.1')}
    ${rect(342, 14, 22, 11, 3, ink)}${rect(365, 17, 2, 5, 1, ink)}
    ${content}
    ${rect(130, 829, 130, 5, 3, ink)}
  </svg>`;
  return { name, png: await sharp(Buffer.from(svg)).png().toBuffer(), targets };
}

export async function locatorScreens() {
  const notes = ['Trip checklist', 'Reading list', 'Studio ideas', 'Weekly plan', 'Recipes', 'Garden journal'];
  const songs = ['Quiet streets', 'Night lights', 'Cloud cover', 'Last train', 'Open skies'];
  const files = ['Project timeline', 'Design brief', 'Meeting notes', 'Reference photos',
    'Budget overview', 'Travel dates', 'Team contacts'];
  return Promise.all([
    screen('notes', false, `
      ${icon(28, 72, 'M9 0h-18l8-8M-9 0l8 8')}${text(60, 79, 'My notes', 22, 700)}
      ${icon(310, 72, search)}${[-6, 0, 6].map(d => rect(358, 70 + d, 4, 4, 2, '#182030')).join('')}
      ${text(20, 130, 'Recently updated', 14, 600, '#596577')}
      ${notes.map((name, i) => `<g transform="translate(16 ${147 + i * 90})">
        ${rect(0, 0, 358, 80, 16, '#fff')}${rect(14, 16, 44, 48, 10, ['#dfebff','#ffe7c4','#d3f3e8'][i % 3])}
        ${icon(36, 40, 'M-8 -11h16v22h-16zM-4 -5h8M-4 0h8M-4 5h5', '#516585')}
        ${text(74, 35, name, 17, 600)}${text(74, 56, 'Dec ' + (21 - i) + '  ·  Personal', 13, 400, '#737986')}
      </g>`).join('')}
      ${rect(303, 730, 64, 64, 21, '#3665dc')}${icon(335, 762, 'M-11 0h22M0 -11v22', '#fff')}
    `, [
      target('返回上一页', 28, 72), target('搜索笔记', 310, 72),
      target('打开更多选项', 360, 72), target('新建一条笔记', 335, 762, 32),
    ]),
    screen('music', true, `
      ${text(22, 85, 'Playlist', 28, 700)}
      ${icon(358, 76, 'M-3 -11h6l1 3 3 1 3 0 2 5-3 2v2l2 3-3 4-3-1-2 1-1 3h-5l-1-3-3-2-3 1-2-5 2-2v-3l-2-2 3-5 3 1 2-1zM4 0a4 4 0 1 1-8 0a4 4 0 1 1 8 0')}
      ${rect(22, 114, 346, 174, 18, '#4c397a')}
      <circle cx="262" cy="193" r="59" fill="#ffa174"/>
      <path d="M22 232Q90 152 205 219T368 175V270Q368 288 350 288H40Q22 288 22 270Z" fill="#8d70bc"/>
      <path d="M22 260Q92 210 209 254T368 226V270Q368 288 350 288H40Q22 288 22 270Z" fill="#36305b"/>
      ${text(22, 337, 'After hours', 25, 700)}${text(22, 360, '5 tracks  ·  18 min', 14, 400, '#b3b3c1')}
      ${icon(348, 339, 'M-5 -3h-4v14h18v-14h-4M0 3v-15M-5 -7l5-5 5 5')}
      ${songs.map((name, i) => `<g transform="translate(22 ${391 + i * 66})">
        ${rect(0, 0, 46, 46, 6, ['#4c7887','#b56656','#5b5095','#425470','#b78159'][i])}
        <circle cx="23" cy="23" r="13" fill="none" stroke="#fff" opacity=".6"/>
        ${text(62, 19, name, 16, 600)}${text(62, 39, 'Nightfall', 13, 400, '#aaa9bb')}
        ${text(310, 27, '3:2' + i, 13, 400, '#aaa9bb')}
      </g>`).join('')}
      ${rect(0, 738, 390, 106, 0, '#21212a')}
      ${icon(65, 765, 'M-10 -1l10-9 10 9v10h-7v-6h-6v6h-7z')}${text(49, 798, 'Home', 12)}
      ${icon(195, 765, search)}${text(176, 798, 'Search', 12)}
      ${icon(325, 765, 'M-8 -9v18M-2 -9v18M4 -9l5 18', '#c7acff')}${text(307, 798, 'Library', 12, 600, '#c7acff')}
    `, [
      target('打开设置', 358, 76), target('分享这个歌单', 348, 339),
      target('搜索歌曲', 195, 774, 36), { description: '打开购物车', bounds: null },
    ]),
    screen('files', false, `
      ${text(22, 86, 'Shared files', 26, 700)}
      ${text(22, 131, 'Name', 14, 600, '#596577')}
      ${icon(72, 126, 'M0 6v-12m-5 5 5-5 5 5', '#596577')}
      ${rect(14, 151, 362, files.length * 86, 16, '#fff')}
      ${files.map((title, i) => `<g transform="translate(0 ${194 + i * 86})">
        ${icon(49, 0, 'M-10 -14h14l6 6v22h-20zM3 -13v7h6M-5 0h10M-5 6h8', '#4464c6')}
        ${text(82, -2, title, 17, 600)}${text(82, 19, 'Shared with team', 13, 400, '#62697a')}
        ${[-7, 0, 7].map(dx => rect(344 + dx, -2, 4, 4, 2, '#182030')).join('')}
        ${i < files.length - 1 ? rect(81, 42, 276, 1, 0, '#e8ebf2') : ''}
      </g>`).join('')}
    `, [
      target('打开 Design brief 这一行的更多选项', 346, 280),
      target('打开 Budget overview 这一行的更多选项', 346, 538),
    ]),
  ]);
}
