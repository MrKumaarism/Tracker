// The app's icons, drawn for it: 24 × 24, one rounded pen line.
// build-css.js turns each into a CSS shape, so an icon needs no font, no
// request and no text that could show up in its place.
const circle = (cx, cy, r) => `<circle cx='${cx}' cy='${cy}' r='${r}'/>`;
const line = (d) => `<path d='${d}'/>`;
const box = (x, y, w, h, r = 2) => `<rect x='${x}' y='${y}' width='${w}' height='${h}' rx='${r}'/>`;

const CLOUD = 'M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 9.5a4.2 4.2 0 0 1 .4 8.4';
const TRASH = 'M4 7h16M9 7V4.5h6V7M6 7l1 13h10l1-13';
const FILE = 'M13.5 3H6.5a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-11zM13.5 3v5.5H19';
const PENCIL = 'M4 20l1-4.5L16.5 4a2.1 2.1 0 0 1 3 0l.5.5a2.1 2.1 0 0 1 0 3L8.5 19zM14.5 6l3.5 3.5';
const BASKET = 'M3 10h18l-2 9.5H5zM8 10l3-6M16 10l-3-6M9.5 13.5v3M14.5 13.5v3';
const PIN = 'M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z';
const ARCHIVE = 'M3.5 4h17v4.5h-17zM5 8.5V20h14V8.5';

module.exports = {
    account_balance: line('M4 6.5h15v13H4zM4 6.5l11-3v3M15 12h5v3h-5a1.5 1.5 0 0 1 0-3z'),
    add: line('M12 5v14M5 12h14'),
    add_circle: circle(12, 12, 9) + line('M12 8v8M8 12h8'),
    add_shopping_cart: line('M3 4h2.5l2 11h10L20 8.5M12.5 3.5v6M9.5 6.5h6') + circle(9, 19.5, 1.4) + circle(16.5, 19.5, 1.4),
    arrow_back: line('M20 12H5M11 6l-6 6 6 6'),
    arrow_down: line('M12 5v14M6 13l6 6 6-6'),
    arrow_up: line('M12 19V5M6 11l6-6 6 6'),
    bike: circle(5.5, 16.5, 3.5) + circle(18.5, 16.5, 3.5) + line('M5.500 16.500L9 10.500h6.500l3 6M9 10.500L7.500 8M12 16.500h-3l-1-4M15.500 10.500L14 6.500h3'),
    calendar_month: box(4, 5, 16, 15) + line('M4 10h16M8 3v4M16 3v4'),
    car: line('M3 16.500V12.500l2-.8L7.200 7h8.300l3 4.500 2.500.8v4.200h-2M15 16.500H9M5 16.500H3M5.500 11.500h12.500M11.500 7v4.500') + circle(7, 16.8, 2) + circle(17, 16.8, 2),
    check: line('M5 12.5l4.5 4.5L19 7.5'),
    chevron_right: line('M9.5 5.5L16 12l-6.500 6.500'),
    close: line('M6 6l12 12M18 6L6 18'),
    cloud_off: line(`${CLOUD}M4 4l16 16`),
    cloud_upload: line(`${CLOUD}M12 21v-8M9 15.500l3-3 3 3`),
    data_object: line('M9 4H7.500A1.500 1.500 0 0 0 6 5.500V10l-2 2 2 2v4.500A1.500 1.500 0 0 0 7.500 20H9M15 4h1.500A1.500 1.500 0 0 1 18 5.500V10l2 2-2 2v4.500a1.500 1.500 0 0 1-1.500 1.500H15'),
    delete: line(`${TRASH}M10 11v5M14 11v5`),
    delete_forever: line(`${TRASH}M9.800 11.500l4.400 4.500M14.200 11.500L9.800 16`),
    delete_sweep: line('M3 7h11M6.500 7V4.500h4V7M4.500 7l.8 13h6.400l.8-13M16.500 11H21M16 15h4M15.500 19H18'),
    download: line('M12 4v11M7.500 10.500L12 15l4.500-4.500M5 20h14'),
    edit: line(PENCIL),
    edit_document: line('M19 11V8.500L13.500 3h-7A1.500 1.500 0 0 0 5 4.500v15A1.500 1.500 0 0 0 6.500 21H10M13.500 3v5.500H19M13 21l.7-3 5.300-5.300 2.300 2.300L16 20.300z'),
    expand_more: line('M5.500 9L12 15.500 18.500 9'),
    explore: line('M7 20.500c5 0 0-8 5-8s0-8 5-8') + circle(5.5, 19.5, 1.6) + circle(18.5, 4.5, 1.6),
    garage: line('M3 20V9.500L12 4l9 5.500V20M7 20v-7h10v7M7 16.500h10'),
    help: circle(12, 12, 9) + line('M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.7.300-1 .8-1 1.700M12 16.700v.1'),
    home: line('M3.500 11.500L12 4l8.500 7.500M6 9.500V20h12V9.500M10 20v-5.500h4V20'),
    info: circle(12, 12, 9) + line('M12 11v5.500M12 7.700v.1'),
    inventory_2: line(`${ARCHIVE}M10 12.500h4`),
    list: line('M9 6.500h11M9 12h11M9 17.500h11M4.500 6.500h.1M4.500 12h.1M4.500 17.500h.1'),
    local_gas_station: line('M5 20.500V5a1.500 1.500 0 0 1 1.500-1.500h6A1.500 1.500 0 0 1 14 5v15.500M3.500 20.500h12M7.500 7h4v3.500h-4zM14 12h1.500a1.500 1.500 0 0 1 1.500 1.500v2.700a1.650 1.650 0 0 0 3.300 0V9L17 5.700'),
    location_on: line(PIN) + circle(12, 10, 2.3),
    login: line('M13.500 4H18a1.500 1.500 0 0 1 1.500 1.500v13A1.500 1.500 0 0 1 18 20h-4.500M4 12h10.500M10.500 8l4 4-4 4'),
    logout: line('M10.500 4H6a1.500 1.500 0 0 0-1.500 1.500v13A1.500 1.500 0 0 0 6 20h4.500M9.500 12H20M16 8l4 4-4 4'),
    pin_drop: line('M12 17s-5-4.500-5-8.500a5 5 0 0 1 10 0C17 12.500 12 17 12 17zM6 20.500h12') + circle(12, 8.5, 1.6),
    restart_alt: line('M5 12a7 7 0 1 0 2.200-5.100L5 9M5 4.500V9h4.500'),
    save: line('M5 4h11l3.500 3.500V20H5zM8 4v5h7V4M8 20v-6h8.500v6'),
    scooter: circle(6, 17, 2.8) + circle(18.5, 17, 2.8) + line('M8.800 17H13c.6-3.500 1.800-5 3.700-6L15 5h-2.500M16.700 11l1.300 3.200M3.500 14c.5-2.500 2-3.500 4.500-3.500h4.500M5 8h6'),
    search: circle(10.5, 10.5, 6.5) + line('M15.500 15.500L20.500 20.500'),
    settings: line('M4 7h8M18 7h2M4 17h2M12 17h8') + circle(15, 7, 2.6) + circle(9, 17, 2.6),
    shopping_basket: line(BASKET),
    speed: line('M4.500 18a9 9 0 1 1 15 0M12 14l4-5') + circle(12, 14, 1.3),
    swap_horiz: line('M4 8.500h14M14.500 5L18 8.500 14.500 12M20 15.500H6M9.500 12L6 15.500 9.500 19'),
    sync: line('M4.500 11a7.600 7.600 0 0 1 13.700-3.500L20 9.500M20 4.500v5h-5M19.500 13a7.600 7.600 0 0 1-13.700 3.500L4 14.500M4 19.500v-5h5'),
    sync_problem: line('M4.500 11a7.600 7.600 0 0 1 13.700-3.500L20 9.500M20 4.500v5h-5M19.500 13a7.600 7.600 0 0 1-13.700 3.500L4 14.500M4 19.500v-5h5M12 8.500v4M12 15.300v.1'),
    table_chart: box(4, 4, 16, 16) + line('M4 9.500h16M10 9.500V20'),
    table_rows: box(4, 4, 16, 16) + line('M4 9.300h16M4 14.700h16'),
    trending_down: line('M3.500 7l6 6 4-4 7 7.500M20.500 11v5.500H15'),
    unarchive: line(`${ARCHIVE}M12 17.500v-6M9.500 13.500l2.500-2.500 2.500 2.500`),
    undo: line('M9 5L4.500 9.500 9 14M4.500 9.500H14a5 5 0 0 1 0 10h-3'),
    dashboard: line('M4 17.500a8.500 8.500 0 1 1 16 0M12 16l3.800-5.500M7 13.500h.1M9 10h.1M17 13.500h.1') + circle(12, 16.5, 1.2),
    insights: line('M4 20V4M4 20h16M8 16v-4M12 16V8M16 16v-6M20 16V6'),
    van: line('M3 16.500V6.500h11v10M14 9.500h3.500L21 13v3.500h-2M15 16.500H9M5 16.500H3M14 13h7') + circle(7, 16.8, 2) + circle(17, 16.8, 2),
    upload: line('M12 16V5M7.500 9.500L12 5l4.500 4.500M5 20h14'),
    upload_file: line(`${FILE}M12 18v-6M9.500 14.500L12 12l2.500 2.500`),
    warning: line('M12 4L2.800 20h18.400zM12 10v4.500M12 17.200v.1'),
};
