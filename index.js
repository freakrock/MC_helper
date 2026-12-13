console.log('=== ВЕРСИЯ КОДА: 2026-12-10 OTK-TOOLS-FULL + RATE-LIMIT + FETCH-TIMEOUT ===');

const TelegramBot = require('node-telegram-bot-api');
const { Pool } = require('pg');
require('dotenv').config();

process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? `${reason.message}\n${reason.stack}` : String(reason);
    console.error('💥 UNHANDLED REJECTION (процесс жив, не падаем):\n' + msg);
});
process.on('uncaughtException', (err) => {
    console.error('💥 UNCAUGHT EXCEPTION (процесс жив, не падаем):\n' + (err && err.stack ? err.stack : String(err)));
});
const bot = new TelegramBot(process.env.BOT_TOKEN, {
    polling: { interval: 300, params: { timeout: 10 } }
});

bot.on('polling_error', (error) => {
    if (error.code === 'ETELEGRAM' && error.message.includes('409')) return;
    if (error.code === 'ETELEGRAM' && error.message.includes('429')) return;
    console.error('polling_error:', error.message);
});

// 🆕 Rate-limit для callback_query: защита от 429 при быстрых нажатиях кнопок
const lastCallbackAt = new Map();
const CALLBACK_MIN_INTERVAL_MS = 400;
setInterval(() => {
    const cutoff = Date.now() - 60000;
    for (const [k, v] of lastCallbackAt) if (v < cutoff) lastCallbackAt.delete(k);
}, 60000);

const CHANNEL = process.env.CHANNEL_ID;
const SHIPMENT_CHANNEL = process.env.SHIPMENT_CHANNEL_ID || CHANNEL;
const TOOL_CHANNEL = process.env.TOOL_CHANNEL_ID || CHANNEL;
const MTS_CHANNEL = process.env.MTS_CHANNEL_ID || process.env.MTS_CHANNEL || TOOL_CHANNEL;
// Канал для заявлений на отсутствие — по умолчанию тот же Общения, что и обращения.
const STATEMENT_CHANNEL = process.env.STATEMENT_CHANNEL_ID || CHANNEL;
// Канал для смен ОТК (по умолчанию — основной канал обращений)
const OTK_CHANNEL = process.env.OTK_CHANNEL_ID || process.env.OTK_CHANNEL || CHANNEL;

const SUMMARY_HOUR = parseInt(process.env.SUMMARY_HOUR || '8', 10);
const INITIAL_ADMIN_ID = process.env.INITIAL_ADMIN_ID;

const statusManagers = process.env.STATUS_MANAGERS ? process.env.STATUS_MANAGERS.split(',').map(id => parseInt(id.trim(), 10)).filter(Boolean) : [];
const mtsManagers = (process.env.MTS_MANAGERS || process.env.MTS_MANAGER_ID || '').split(',').map(id => parseInt(id.trim(), 10)).filter(Boolean);
// Список Telegram ID, которые могут согласовывать заявления на отсутствие
const statementApprovers = (process.env.STATEMENT_APPROVERS || '').split(',').map(id => parseInt(id.trim(), 10)).filter(Boolean);

const CAT = { equipment: '🔧 Оборудование', facility: '🏢 Помещения', tools: '🔨 Инструмент', other: '📝 Другое' };
const STATUS = { open: '🔴 Открыт', in_progress: '🟡 В работе', resolved: '🟢 Решено', closed: '⚪ Закрыто' };
const ASSIGNEES = ['Бухтияров А.С.', 'Мурадян В.А.', 'Зуев А.А.', 'Солодовников В.В.', 'Солодовников А.В.'];
const DAY = 24 * 60 * 60 * 1000;

const esc = (t) => String(t || '').replace(/([_*\[\]()~`>#+=|{}.!\\-])/g, '\\$1');
const trunc = (t, n) => (t && t.length > n ? t.substring(0, n) + '…' : t || '');
const daysLeft = (deadline) => Math.ceil((new Date(deadline) - Date.now()) / DAY);

let pool;

const mtsDialogState = new Map();
const mtsRejectState = new Map();
// Состояние ввода причины отказа для заявления (аналог mtsRejectState)
const stmtRejectState = new Map();

const MTS_PRIORITIES = {
    urgent: { label: '🔴 Срочно (1-2 дня)', days: 2 },
    normal: { label: '🟡 Обычная (неделя)', days: 7 },
    planned: { label: '🟢 Плановая (2 недели)', days: 14 },
    month: { label: '📅 Месяц', days: 30 }
};

// Справочники причин и статусов заявления
const STMT_REASONS = { family: '👨‍👩‍👧 Семья', health: '🏥 Здоровье', study: '🎓 Учеба', vacation: '🏖 Отпуск', other: '📝 Другое' };
const STMT_STATUS = { pending: '⏳ Ожидает решения', approved: '✅ Согласовано', rejected: '❌ Отклонено' };

// Расшифровка должностей для напоминания об отсутствующих
const ROLE_TO_POSITION_PRINT = {
  'ОТК':        'Контролёр ОТК',
  'МСР':        'слесарь МСР', 
  'ЧПУ':        'Оператор ЧПУ',
  'Наладчик':   'Наладчик оборудования с ЧПУ',
  'ИТР':        'Инженерно-технический работник',
  'Директор':   'Генеральный директор',
  'ЛПУ':        'пильщик', 
};

// Человекочитаемая часть дня для заявлений (null = полный день)
function statementDayPartLabel(p) {
    if (!p || p.dayType !== 'partial') return null;
    if (p.dayPart === 'morning') return 'до обеда (07:00–12:00)';
    if (p.dayPart === 'afternoon') return 'после обеда (12:00–16:00)';
    if (p.dayPart === 'hours' && p.hoursFrom && p.hoursTo) return `${p.hoursFrom}–${p.hoursTo}`;
    return 'частично';
}

function buildMtsFullMessage(p) {
    const statusLabels = {
        new: '🆕 *НОВАЯ ЗАЯВКА МТС*', approved: '✅ *СОГЛАСОВАНО*', rejected: '❌ *ОТКЛОНЕНО*',
        in_progress: '⏳ *В РАБОТЕ*', done: '📦 *ВЫДАНО / ПРИОБРЕТЕНО*', closed: '⚪ *ЗАЯВКА ЗАКРЫТА*'
    };
    const priorityLabel = MTS_PRIORITIES[p.priority]?.label || '🟡 Обычная';
    const header = statusLabels[p.status] || '🔄 *ОБНОВЛЕНИЕ МТС*';

    let text = `${header}\n\n`;
    text += `👤 *Инициатор:* ${esc(p.initiatorName)}\n`;
    text += `📅 *Создана:* ${formatDateTimeRu(p.createdAt)}\n`;
    text += `🎯 *Приоритет:* ${priorityLabel}\n\n`;
    text += `🛒 *Что нужно:*\n${esc(p.whatToBuy)}\n`;
    text += `🔢 *Количество:* ${p.quantity || '—'} ${esc(p.unit || 'шт')}\n\n`;
    text += `📝 *Для чего:*\n${esc(p.purpose)}\n\n`;
    text += `⏰ *Срок:* до ${formatDateRu(p.deadline)}\n`;

    if (p.status === 'approved') text += `\n👤 *Согласовал:* ${esc(p.approvedBy)}`;
    if (p.status === 'rejected') text += `\n⚠️ *Причина:* ${esc(p.rejectReason)}`;
    if (p.status === 'in_progress') text += `\n👷 *Снабженец:* ${esc(p.assignedTo)}`;
    if (p.status === 'done') text += `\n📤 *Выдал:* ${esc(p.deliveredBy)}`;
    if (p.status === 'closed') text += `\n🏁 *Закрыта:* ${formatDateTimeRu(p.closedAt)}`;

    return text;
}

function getMtsKeyboard(requestId, status) {
    const kb = { inline_keyboard: [] };
    if (status === 'new') {
        kb.inline_keyboard.push([{ text: '✅ Согласовать', callback_data: `mts_approve:${requestId}` }, { text: '❌ Отклонить', callback_data: `mts_reject:${requestId}` }]);
    } else if (status === 'approved') {
        kb.inline_keyboard.push([{ text: '⏳ В работу', callback_data: `mts_start:${requestId}` }, { text: '📦 Выдано', callback_data: `mts_done:${requestId}` }]);
    } else if (status === 'in_progress') {
        kb.inline_keyboard.push([{ text: '📦 Выдано', callback_data: `mts_done:${requestId}` }]);
    } else if (status === 'done') {
        kb.inline_keyboard.push([{ text: '⚪ Закрыть', callback_data: `mts_close:${requestId}` }]);
    }
    return kb;
}

// Клавиатура для заявления: кнопки только пока status==='pending'
function getStatementKeyboard(stmtId, status) {
    if (status !== 'pending') return { inline_keyboard: [] };
    return {
        inline_keyboard: [
            [{ text: '✅ Согласовать', callback_data: `stmt_approve:${stmtId}` }],
            [{ text: '❌ Отклонить', callback_data: `stmt_reject:${stmtId}` }]
        ]
    };
}

// Текст карточки заявления (создание и обновление одним билдером)
function buildStatementText(p, isNew) {
    const reasonLabel = STMT_REASONS[p.reason] || p.reason || '—';
    const period = `${formatDateRu(p.dateFrom)} – ${formatDateRu(p.dateTo)}`;
    const partLabel = statementDayPartLabel(p);
    const header = isNew ? '📝 *НОВОЕ ЗАЯВЛЕНИЕ НА ОТСУТСТВИЕ*' : `${STMT_STATUS[p.status] || p.status}`;

    let text = `${header}\n\n`;
    text += `👤 *Заявитель:* ${esc(p.username)}\n`;
    if (p.role) text += `🎭 *Должность:* ${esc(ROLE_TO_POSITION_PRINT[p.role] || p.role)}\n`;
    text += `📅 *Период:* ${period}\n`;
    if (partLabel) text += `🕐 *Часть дня:* ${partLabel}\n`;
    text += `💡 *Причина:* ${reasonLabel}\n`;
    if (p.comment) text += `🗣 *Комментарий:* ${esc(trunc(p.comment, 200))}\n`;

    if (!isNew) {
        if (p.decidedBy) text += `👔 *Решил:* ${esc(p.decidedBy)}\n`;
        if (p.decidedAt) text += `🕒 *Когда:* ${formatDateTimeRu(p.decidedAt)}\n`;
        if (p.status === 'rejected' && p.rejectReason) text += `⚠️ *Причина отказа:* ${esc(p.rejectReason)}\n`;
    } else {
        text += `\n⏳ Статус: Ожидает решения`;
    }

    return text;
}

// 🆕 Текст карточки смены ОТК — ПОЛНЫЙ словарь инструментов (7 позиций)
function buildOtkShiftText(p, isUpdate) {
    const TOOLS = {
        caliper: '🔧 Штангенциркуль',
        indicator: '📏 Индикатор',
        magnetic_stand: '🧲 Магнитная стойка',
        // 🆕 Новые инструменты (синхронно с формой ОТК и админкой)
        indicator_stand: '📏🧲 Индикатор с магнитной стойкой',
        microscope: '🔬 Микроскоп',
        cmm: '📐 КИМ',
        depth_gauge: '📍 Глубиномер'
    };
    const header = isUpdate ? '🔄 *ОБНОВЛЕНИЕ: СМЕНА ОТК*' : '✅ *СМЕНА ОТК СДАНА*';
    let text = `${header}\n\n`;
    text += `👤 *Дежурный:* ${esc(p.username || '—')}\n`;
    text += `🕒 *Время:* ${formatDateTimeRu(p.submittedAt)}\n\n`;
    text += `*Инструменты:*\n`;
    (p.items || []).forEach(it => {
        const tool = TOOLS[it.tool] || it.tool;
        const icon = it.status === 'ok' ? '🟢' : '🔴';
        text += `${icon} ${tool}\n`;
        if (it.comment) text += `    ⚠️ _${esc(it.comment)}_\n`;
    });
    if (p.generalComment) text += `\n💬 ${esc(p.generalComment)}`;
    const hasIssue = (p.items || []).some(it => it.status === 'issue');
    text += `\n\n${hasIssue ? '⚠️ Есть замечания — проверить!' : '👍 Всё на месте'}`;
    return text;
}

function startMtsDialog(msg) {
    mtsDialogState.set(msg.from.id, { step: 'what_to_buy', data: {}, initiatorName: userNameFromTelegram(msg.from), initiatorUsername: msg.from.username || '' });
    return bot.sendMessage(msg.from.id, '🛒 *Создание заявки МТС*\n\n📝 *Шаг 1/5: Что нужно купить?*\nОпишите подробно.\n\n_Отмена: /cancel_', { parse_mode: 'Markdown' });
}

function moscowNow() {
    const parts = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
    const get = (t) => parts.find(p => p.type === t).value;
    return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: parseInt(get('hour'), 10) };
}

function formatDateRu(date) { if (!date) return '—'; const d = new Date(date); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('ru-RU'); }
function formatDateTimeRu(date) { if (!date) return '—'; const d = new Date(date); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
function userNameFromTelegram(from) { return [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.username || `ID:${from?.id || '?'}`; }

async function initAdminsTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS tg_admins (user_id BIGINT PRIMARY KEY, username VARCHAR(128), added_at TIMESTAMPTZ DEFAULT NOW());`);
    if (INITIAL_ADMIN_ID) {
        const { rows } = await pool.query('SELECT 1 FROM tg_admins WHERE user_id = $1', [INITIAL_ADMIN_ID]);
        if (rows.length === 0) await pool.query('INSERT INTO tg_admins (user_id, username) VALUES ($1, $2)', [INITIAL_ADMIN_ID, 'Первичный админ']);
    }
}
async function isAdmin(userId) { if (!userId) return false; const { rows } = await pool.query('SELECT 1 FROM tg_admins WHERE user_id = $1', [userId]); return rows.length > 0; }
async function canChangeStatus(userId) { return (await isAdmin(userId)) || statusManagers.includes(userId); }
async function canManageMts(userId) { return (await isAdmin(userId)) || mtsManagers.includes(userId); }
// Право согласовать заявление: admin ИЛИ явный список утверждающих
async function canApproveStatement(userId) { return (await isAdmin(userId)) || statementApprovers.includes(userId); }
async function addAdmin(userId, username) { await pool.query(`INSERT INTO tg_admins (user_id, username) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username`, [userId, username]); }
async function removeAdmin(userId) { await pool.query('DELETE FROM tg_admins WHERE user_id = $1', [userId]); }
async function getAdmins() { const { rows } = await pool.query('SELECT user_id, username, added_at FROM tg_admins ORDER BY added_at'); return rows; }

async function initDb() {
    await pool.query(`CREATE TABLE IF NOT EXISTS tg_outbox (id SERIAL PRIMARY KEY, type VARCHAR(64) NOT NULL, ticket_id VARCHAR(128) NOT NULL, payload JSONB NOT NULL, done BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW()); CREATE INDEX IF NOT EXISTS idx_outbox_done ON tg_outbox(done, created_at);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS tg_commands (id SERIAL PRIMARY KEY, action VARCHAR(64) NOT NULL, ticket_id VARCHAR(128) NOT NULL, value TEXT, author VARCHAR(128), done BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW()); CREATE INDEX IF NOT EXISTS idx_commands_done ON tg_commands(done, created_at);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS tg_messages (ticket_id VARCHAR(128) PRIMARY KEY, message_id BIGINT NOT NULL);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS tg_tickets_cache (ticket_id VARCHAR(128) PRIMARY KEY, payload JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS tg_reminder_log (ticket_id VARCHAR(128), kind VARCHAR(64), PRIMARY KEY (ticket_id, kind));`);
    await initAdminsTable();
}

async function getMessageId(ticketId) { const { rows } = await pool.query('SELECT message_id FROM tg_messages WHERE ticket_id = $1', [ticketId]); return rows[0]?.message_id || null; }
async function saveMessageId(ticketId, messageId) { await pool.query(`INSERT INTO tg_messages (ticket_id, message_id) VALUES ($1, $2) ON CONFLICT (ticket_id) DO UPDATE SET message_id = EXCLUDED.message_id`, [ticketId, messageId]); }
async function upsertCache(ticketId, payload) { await pool.query(`INSERT INTO tg_tickets_cache (ticket_id, payload) VALUES ($1, $2) ON CONFLICT (ticket_id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`, [ticketId, JSON.stringify(payload)]); }

function buildText(p) {
    if (!p || typeof p !== 'object') return '⚠️ *ОБРАЩЕНИЕ (без данных)*';
    const username = (p.username && String(p.username).trim()) || (p.fullName && String(p.fullName).trim()) || (p.firstName && String(p.firstName).trim()) || (p.userId && `Пользователь #${p.userId}`) || 'Анонимный пользователь';
    const d = formatDateTimeRu(p.createdAt);
    const subject = (p.subject && String(p.subject).trim()) || '(тема не указана)';
    const description = (p.description && String(p.description).trim()) || '(описание не указано)';
    const category = CAT[p.category] || p.category || '📝 Другое';
    const status = STATUS[p.status] || p.status || '🔴 Открыт';
    let s = `🆕 *ОБРАЩЕНИЕ*\n\n👤 *${esc(username)}*\n${category}\n\n*Тема:* ${esc(subject)}\n${esc(trunc(description, 300))}\n\n📅 ${d}\n${status}`;
    if (p.assignee) s += ` · 👷 ${esc(p.assignee)}`;
    if (p.deadline) s += ` · ⏰ до ${formatDateRu(p.deadline)}`;
    if (p.responsesCount) s += `\n\n💬 _Ответов: ${p.responsesCount}_\nПоследний: ${esc(trunc(p.lastResponse?.text || '', 120))}`;
    return s;
}

const keyboard = (id) => ({ inline_keyboard: [[{ text: '🟡 В работу', callback_data: `status:${id}:in_progress` }, { text: '🟢 Решено', callback_data: `status:${id}:resolved` }], [{ text: '🔴 Открыть', callback_data: `status:${id}:open` }, { text: '⚪ Закрыть', callback_data: `status:${id}:closed` }], [{ text: '👷 Назначить ▾', callback_data: `amenu:${id}` }, { text: '💬 Ответить', callback_data: `reply:${id}` }], [{ text: '⏰ Срок ▾', callback_data: `dlmenu:${id}` }]] });
const mainKeyboard = { keyboard: [[{ text: '📋 Обращения' }, { text: '🔴 Просроченные' }], [{ text: '👷 Без ответственного' }, { text: '☀️ Сводка' }], [{ text: '🛒 Заявка МТС' }], [{ text: '❓ Справка' }]], resize_keyboard: true };

function buildShipmentText(type, p) {
    if (type.endsWith('_batch') && p.items) {
        const HEADER = type.includes('shipped') ? '✅ *ОТГРУЖЕНО*' : (type.includes('updated') ? '📊 *ОБНОВЛЕНИЕ*' : '📦 *НОВАЯ ОТГРУЗКА*');
        let s = `${HEADER}\n\n🏢 *Заказчик:* ${esc(p.customer)}\n📅 *Дата:* ${formatDateRu(p.shipmentDate)}\n📋 *Статус:* ${esc(p.status || 'Запланировано')}\n\n| № | Наименование | План | Факт |\n|---|---|---|---|\n`;
        p.items.forEach((item, idx) => {
            const name = esc(item.itemName || item.name || 'Без названия');
            const spec = item.specification ? ` (${esc(item.specification)})` : '';
            const qty = item.quantity ?? '—'; const fact = item.fact !== undefined && item.fact !== null ? item.fact : '—';
            s += `| ${idx + 1} | ${name}${spec} | ${qty} | ${fact} |\n`;
        });
        return s;
    }
    return `📦 *ОТГРУЗКА*\n\n🏢 *Заказчик:* ${esc(p.customer)}\n📅 *Дата:* ${formatDateRu(p.shipmentDate)}\n📦 *Состав:* ${esc(p.itemName || p.name)}\nПлан: *${p.quantity ?? '—'} шт* / Факт: *${p.fact ?? '—'} шт*`;
}
async function sendShipmentPost(type, payload) {
    if (!payload || (!payload.customer && !payload.items?.length)) return;
    try { await bot.sendMessage(SHIPMENT_CHANNEL, buildShipmentText(type, payload), { parse_mode: 'Markdown' }); } 
    catch (e) { if (e.message && e.message.includes('400')) await bot.sendMessage(SHIPMENT_CHANNEL, buildShipmentText(type, payload).replace(/[*_\\]/g, '')).catch(() => {}); }
}

const TOOLREQ_REASON = { wear: '📉 Износ', broken: '💥 Поломка', new_op: '🆕 Новая операция', other: '📝 Другое' };
const TOOLREQ_STATUS = { pending: '🟡 Ожидает одобрения', approved: '✅ Одобрена', rejected: '❌ Отклонена', sent_to_warehouse: '📦 Отправлена на склад' };
function buildToolRequestText(p) {
    if (!p || typeof p !== 'object') return '⚠️ Заявка без данных';
    const items = (p.items || []).map((it, i) => `${i + 1}\\. ${esc(it.toolName || '?')} — *${it.quantity} шт*`).join('\n');
    let s = '🛠️ *ЗАЯВКА НА ИНСТРУМЕНТ*\n\n';
    s += `👤 *${esc(p.employeeName || 'Сотрудник')}*\n🏭 Оборудование: ${esc(p.equipmentName || '?')}\n`;
    if (p.productName) s += `⚙️ Деталь: ${esc(p.productName)}\n`;
    s += `📅 ${formatDateTimeRu(p.createdAt)}\n\n*Состав:*\n${items || '_пусто_'}\n\n📝 Причина: ${TOOLREQ_REASON[p.reason] || esc(p.reason || '—')}`;
    if (p.comment) s += `\n💬 ${esc(trunc(p.comment, 200))}`;
    s += `\n\n${TOOLREQ_STATUS[p.status] || p.status || '—'}`;
    if (p.approvedBy) s += ` · 👤 ${esc(p.approvedBy)}`;
    if (p.rejectComment) s += `\n⚠️ _${esc(trunc(p.rejectComment, 200))}_`;
    return s;
}
const toolReqKeyboard = (id, status) => status !== 'pending' ? { inline_keyboard: [] } : { inline_keyboard: [[{ text: '✅ Одобрить', callback_data: `toolreq_approve:${id}` }], [{ text: '❌ Отклонить', callback_data: `toolreq_reject:${id}` }]] };
async function sendToolRequestPost(item) {
    const p = item.payload || {}; const id = String(p._id || '').replace('toolreq_', ''); if (!id) return;
    const mapId = `toolreq_${id}`; const text = buildToolRequestText(p); const existingId = await getMessageId(mapId);
    try {
        if (item.type === 'employee_tool_request' && !existingId) {
            const msg = await bot.sendMessage(TOOL_CHANNEL, text, { parse_mode: 'Markdown', reply_markup: toolReqKeyboard(id, p.status || 'pending') });
            await saveMessageId(mapId, msg.message_id);
        } else if (existingId) {
            await bot.editMessageText(text, { chat_id: TOOL_CHANNEL, message_id: existingId, parse_mode: 'Markdown', reply_markup: toolReqKeyboard(id, p.status || 'pending') }).catch((e) => {
                if (e.message && e.message.includes('not found')) bot.sendMessage(TOOL_CHANNEL, text, { parse_mode: 'Markdown', reply_markup: toolReqKeyboard(id, p.status || 'pending') }).then(msg => saveMessageId(mapId, msg.message_id)).catch(() => {});
            });
        }
    } catch (e) {
        if (e.message && e.message.includes('400')) {
            const safeText = text.replace(/[*_\\]/g, '');
            if (existingId) await bot.editMessageText(safeText, { chat_id: TOOL_CHANNEL, message_id: existingId, reply_markup: toolReqKeyboard(id, p.status || 'pending') }).catch(() => {});
            else await bot.sendMessage(TOOL_CHANNEL, safeText, { reply_markup: toolReqKeyboard(id, p.status || 'pending') }).catch(() => {});
        }
    }
}

async function sendTextToChannel(channelId, text, contextName = '') {
    try { await bot.sendMessage(channelId, text, { parse_mode: 'Markdown' }); if (contextName) console.log(`✅ ${contextName} отправлен`); return true; } 
    catch (e) { if (e.message && e.message.includes('400')) { await bot.sendMessage(channelId, String(text || '').replace(/[*_\\]/g, '')).catch(() => {}); return true; } return false; }
}

async function sendMtsConfirmation(userId, dialog) {
    const { data, initiatorName } = dialog;
    let text = '📋 *Шаг 5/5: Проверьте заявку*\n\n';
    text += `👤 *От:* ${esc(initiatorName)}\n🛒 *Что нужно:*\n${esc(data.whatToBuy)}\n🔢 *Количество:* ${data.quantity} ${esc(data.unit || 'шт')}\n`;
    text += `📝 *Для чего:*\n${esc(data.purpose)}\n⏰ *Приоритет:* ${MTS_PRIORITIES[data.priority]?.label || '🟡 Обычная'}\n📅 *Срок:* до ${formatDateRu(data.deadline)}\n`;
    if (data.photoFileId) text += '📷 *Фото:* прикреплено\n';
    await bot.sendMessage(userId, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '✅ Отправить', callback_data: 'mts_send' }, { text: '❌ Отмена', callback_data: 'mts_cancel' }]] } });
}

let isSyncing = false;
async function syncOutbox() {
    if (isSyncing || !pool) return;
    isSyncing = true;
    try {
        const { rows: items } = await pool.query(`
            UPDATE tg_outbox SET done = TRUE
            WHERE id IN (SELECT id FROM tg_outbox WHERE done = FALSE ORDER BY created_at ASC LIMIT 5 FOR UPDATE SKIP LOCKED)
            RETURNING *
        `);
        if (items.length === 0) return;

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (i > 0) await new Promise(r => setTimeout(r, 1200));
            console.log(`[SYNC] #${item.id} type="${item.type}" ticket="${item.ticket_id}"`);
            try {
                if (item.type === 'weekly_report_tickets') await sendTextToChannel(CHANNEL, item.payload?.text || '❌ Отчёт недоступен', 'Отчёт по тикетам');
                else if (item.type === 'weekly_report_tools') await sendTextToChannel(TOOL_CHANNEL, item.payload?.text || '❌ Отчёт недоступен', 'Отчёт по инструменту');
                else if (item.type === 'weekly_report_shipments') await sendTextToChannel(SHIPMENT_CHANNEL, item.payload?.text || '❌ Отчёт недоступен', 'Отчёт по отгрузкам');
                else if (item.type === 'tool_forecast') await sendTextToChannel(TOOL_CHANNEL, item.payload?.text || 'Прогноз недоступен', 'Прогноз инструмента');
                else if (item.type === 'tool_reminder') await sendTextToChannel(TOOL_CHANNEL, item.payload?.text || 'Напоминание недоступно', 'Напоминание о заявках');

                // ===== ЗАЯВЛЕНИЯ НА ОТСУТСТВИЕ =====
                else if (item.type === 'statement_created' || item.type === 'statement_updated') {
                    const p = item.payload || {};
                    const stmtId = String(p._id || '');
                    if (!stmtId) { console.error('[SYNC] statement без _id'); continue; }
                    const ticketId = `stmt_${stmtId}`;
                    const existingMessageId = await getMessageId(ticketId);
                    const isNew = item.type === 'statement_created';
                    const text = buildStatementText(p, isNew);
                    const kb = getStatementKeyboard(stmtId, p.status);
                    const sendSafe = async (t, markup) => {
                        try { return await bot.sendMessage(STATEMENT_CHANNEL, t, { parse_mode: 'Markdown', reply_markup: markup }); }
                        catch (e) {
                            if (e.message && e.message.includes('400')) return await bot.sendMessage(STATEMENT_CHANNEL, t.replace(/[*_\\]/g, ''), { reply_markup: markup });
                            throw e;
                        }
                    };
                    try {
                        if (isNew || !existingMessageId) {
                            const msg = await sendSafe(text, kb);
                            await saveMessageId(ticketId, msg.message_id);
                            console.log(`[SYNC] statement создан, msg=${msg.message_id}`);
                        } else {
                            try {
                                await bot.editMessageText(text, { chat_id: STATEMENT_CHANNEL, message_id: existingMessageId, parse_mode: 'Markdown', reply_markup: kb });
                                console.log(`[SYNC] statement отредактирован msg=${existingMessageId}`);
                            } catch (ee) {
                                const m = ee.message || '';
                                if (m.includes('message is not modified')) {
                                    console.log(`[SYNC] statement msg=${existingMessageId}: текст не изменился, редактирование не требуется`);
                                } else if (m.includes('not found') || m.includes('MESSAGE_ID_INVALID') || m.includes('400')) {
                                    const msg = await sendSafe(text, kb);
                                    await saveMessageId(ticketId, msg.message_id);
                                    console.log(`[SYNC] statement: пост потерян/битый, заменён на msg=${msg.message_id}`);
                                } else throw ee;
                            }
                        }
                    } catch (e) { console.error('[SYNC] statement critical:', e.message); }
                }

                // ===== МТС =====
                else if (item.type === 'mts_new' || item.type === 'mts_updated') {
                    const p = item.payload || {};
                    const reqId = String(p.requestId || '');
                    const ticketId = `mts_${reqId}`;
                    const existingId = await getMessageId(ticketId);
                    if (item.type === 'mts_updated') {
                        const statusLabels = { new: '🆕 Новая', approved: '✅ Согласовано', rejected: '❌ Отклонено', in_progress: '⏳ В работе', done: '📦 Выдано', closed: '⚪ Закрыто' };
                        const notifyText = `🔄 *ОБНОВЛЕНИЕ ЗАЯВКИ МТС*\n\n📦 *Что:* ${esc(p.whatToBuy)}\n👤 *Инициатор:* ${esc(p.initiatorName)}\n🔄 *Новый статус:* ${statusLabels[p.status] || p.status}\n` +
                            (p.assignedTo ? `👷 *Снабженец:* ${esc(p.assignedTo)}\n` : '') +
                            (p.deliveredBy ? `📤 *Выдал:* ${esc(p.deliveredBy)}\n` : '') +
                            (p.rejectReason ? `⚠️ *Причина:* ${esc(p.rejectReason)}\n` : '');
                        await bot.sendMessage(MTS_CHANNEL, notifyText, { parse_mode: 'Markdown' }).catch(e => console.error('[SYNC] MTS notify:', e.message));
                    }
                    const fullText = buildMtsFullMessage(p);
                    const kb = getMtsKeyboard(reqId, p.status);
                    try {
                        if (item.type === 'mts_new' || !existingId) {
                            let msg;
                            if (p.photoFileId) {
                                const cap = fullText.length > 1024 ? fullText.substring(0, 1020) + '...' : fullText;
                                msg = await bot.sendPhoto(MTS_CHANNEL, p.photoFileId, { caption: cap, parse_mode: 'Markdown', reply_markup: kb });
                            } else {
                                msg = await bot.sendMessage(MTS_CHANNEL, fullText, { parse_mode: 'Markdown', reply_markup: kb });
                            }
                            await saveMessageId(ticketId, msg.message_id);
                        } else {
                            const doEdit = p.photoFileId
                                ? () => bot.editMessageCaption(fullText, { chat_id: MTS_CHANNEL, message_id: existingId, parse_mode: 'Markdown', reply_markup: kb })
                                : () => bot.editMessageText(fullText, { chat_id: MTS_CHANNEL, message_id: existingId, parse_mode: 'Markdown', reply_markup: kb });
                            try { await doEdit(); }
                            catch (ee) {
                                const m2 = ee.message || '';
                                if (m2.includes('message is not modified')) {
                                    console.log(`[SYNC] mts msg=${existingId}: текст не изменился, пропускаем`);
                                } else if (m2.includes('not found') || m2.includes('MESSAGE_ID_INVALID') || m2.includes('400')) {
                                    let nm;
                                    if (p.photoFileId) nm = await bot.sendPhoto(MTS_CHANNEL, p.photoFileId, { caption: fullText.replace(/[*_\\]/g, ''), reply_markup: kb });
                                    else nm = await bot.sendMessage(MTS_CHANNEL, fullText.replace(/[*_\\]/g, ''), { reply_markup: kb });
                                    await saveMessageId(ticketId, nm.message_id);
                                } else throw ee;
                            }
                        }
                    } catch (e) { console.error('[SYNC] MTS critical:', e.message); }
                }
                else if (item.type === 'mts_reminder') { await bot.sendMessage(MTS_CHANNEL, item.payload?.text, { parse_mode: 'Markdown' }).catch(() => {}); }

                // ===== ИНСТРУМЕНТ =====
                else if (item.type === 'employee_tool_request' || item.type === 'employee_tool_request_updated') { await sendToolRequestPost(item); }

                // ===== BOOTSTRAP / ОБНОВЛЕНИЕ ТИКЕТОВ =====
                else if (item.type === 'sync') {
                    const payload = item.payload || {};
                    await upsertCache(item.ticket_id, payload);
                    if (payload.subject || payload.description || payload.username) {
                        const existingId = await getMessageId(item.ticket_id);
                        if (existingId) await bot.editMessageText(buildText(payload), { chat_id: CHANNEL, message_id: existingId, parse_mode: 'Markdown', reply_markup: keyboard(item.ticket_id) }).catch(() => {});
                    }
                }

                // ===== ОТГРУЗКИ =====
                else if (item.type.startsWith('shipment_')) { await sendShipmentPost(item.type, item.payload); }

                // ===== WEB-ЗАЯВКА НА СКЛАД =====
                else if (item.type === 'web_tool_request') {
                    const p = item.payload || {};
                    const itemsList = (p.items || []).map((it, i) => `${i + 1}. ${it.toolName} — ${it.orderQuantity || it.quantity} шт`).join('\n');
                    await sendTextToChannel(TOOL_CHANNEL, `🌐 *НОВАЯ ЗАЯВКА ИЗ ВЕБ-ВЕРСИИ*\n\n👤 *Инициатор:* ${p.createdBy || 'Технолог'}\n📦 *Позиций:* ${p.items?.length || 0}\n🔢 *Всего штук:* ${p.totalOrderQty || 0}\n📝 *Комментарий:* ${p.note || '—'}\n\n*Состав:*\n${itemsList}\n\n_✅ Заявка уже создана и передана на склад._`, 'Заявка из веб-версии');
                }

                // ===== СМЕНЫ ОТК =====
                else if (item.type === 'otk_shift_created' || item.type === 'otk_shift_updated') {
                    const p = item.payload || {};
                    const isUpdate = item.type === 'otk_shift_updated';
                    await sendTextToChannel(OTK_CHANNEL, buildOtkShiftText(p, isUpdate), 'Смена ОТК');
                }

                // ===== ФОЛБЭК: обычные тикеты =====
                else {
                    const payload = item.payload || {};
                    if (!payload.subject && !payload.description && !payload.username) continue;
                    const text = buildText(payload);
                    const existingId = await getMessageId(item.ticket_id);
                    if (existingId) {
                        const editResult = await bot.editMessageText(text, { chat_id: CHANNEL, message_id: existingId, parse_mode: 'Markdown', reply_markup: keyboard(item.ticket_id) })
                            .catch((e) => (e.message && (e.message.includes('not found') || e.message.includes('MESSAGE_ID_INVALID'))) ? 'STALE' : null);
                        if (editResult === 'STALE') {
                            await pool.query('DELETE FROM tg_messages WHERE ticket_id = $1', [item.ticket_id]);
                            const msg = await bot.sendMessage(CHANNEL, text.replace(/[*_\\]/g, ''), { reply_markup: keyboard(item.ticket_id) });
                            await saveMessageId(item.ticket_id, msg.message_id);
                        }
                    } else {
                        const msg = await bot.sendMessage(CHANNEL, text.replace(/[*_\\]/g, ''), { reply_markup: keyboard(item.ticket_id) });
                        await saveMessageId(item.ticket_id, msg.message_id);
                    }
                    await upsertCache(item.ticket_id, payload);
                }
            } catch (e) {
                // 🆕 Умный retry при 429: ждём retry_after (макс 30с) и ставим запись обратно в очередь
                if (e.message && e.message.includes('429')) {
                    const retryAfter = parseInt((e.message.match(/retry after (\d+)/) || [])[1], 10) || 5;
                    const waitSec = Math.min(retryAfter, 30);
                    console.warn(`[SYNC] 429 rate limit на ${item.type} #${item.id}, повтор через ${waitSec}с`);
                    await new Promise(r => setTimeout(r, waitSec * 1000));
                    await pool.query('INSERT INTO tg_outbox (type, ticket_id, payload) VALUES ($1,$2,$3)', [item.type, item.ticket_id, JSON.stringify(item.payload)]).catch(() => {});
                } else {
                    console.error(`[SYNC] ошибка ${item.type} #${item.id}:`, e.message);
                }
            }
        }
    } catch (e) { console.error('[SYNC] цикл:', e.message); }
    finally { isSyncing = false; }
}

const FILTERS = { active: { label: '🔥 Активные', test: p => p.status === 'open' || p.status === 'in_progress' }, overdue: { label: '🔴 Просроченные', test: p => (p.status === 'open' || p.status === 'in_progress') && p.deadline && daysLeft(p.deadline) < 0 }, noassign: { label: '👷 Без ответственного', test: p => (p.status === 'open' || p.status === 'in_progress') && !p.assignee }, all: { label: '📦 Все обращения', test: () => true } };
async function listToChat(chatId, filterKey) {
    const filter = FILTERS[filterKey] || FILTERS.active; const { rows } = await pool.query('SELECT ticket_id, payload FROM tg_tickets_cache ORDER BY updated_at DESC');
    const items = rows.filter(r => filter.test(r.payload)).slice(0, 12);
    if (items.length === 0) return bot.sendMessage(chatId, `😌 ${filter.label}: ничего не найдено`);
    const inlineKeyboard = items.map(r => {
        const p = r.payload; const dl = p.deadline ? ` · ⏰${daysLeft(p.deadline) < 0 ? '🔴' : ''}${formatDateRu(p.deadline)}` : '';
        const statusIcon = STATUS[p.status]?.split(' ')[0] || '📝'; const subject = trunc(p.subject || '(без темы)', 32);
        const ticketId = String(r.ticket_id); const safeCallbackData = `ticket:${ticketId}`.length > 64 ? `ticket:${ticketId.substring(0, 56)}` : `ticket:${ticketId}`;
        return [{ text: `${statusIcon} ${subject}${dl}`, callback_data: safeCallbackData }];
    });
    await bot.sendMessage(chatId, `${filter.label} — ${items.length} шт. Нажми на тикет:`, { reply_markup: { inline_keyboard: inlineKeyboard } });
}

async function buildSummaryText() {
    const { rows } = await pool.query('SELECT ticket_id, payload FROM tg_tickets_cache ORDER BY updated_at DESC');
    const active = rows.filter(r => r.payload.status === 'open' || r.payload.status === 'in_progress');
    const opened = active.filter(r => r.payload.status === 'open'); const overdue = active.filter(r => r.payload.deadline && daysLeft(r.payload.deadline) < 0);
    const today = active.filter(r => r.payload.deadline && daysLeft(r.payload.deadline) === 0); const soon = active.filter(r => r.payload.deadline && daysLeft(r.payload.deadline) > 0 && daysLeft(r.payload.deadline) <= 3);
    const noAssign = active.filter(r => !r.payload.assignee); const dateRu = new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' });
    let s = `☀️ *СВОДКА* — ${dateRu}\n\n📊 Активных: *${active.length}* (🔴 ${opened.length} открыто / 🟡 ${active.length - opened.length} в работе)\n🔴 Просрочено: *${overdue.length}* · ⏰ Срок сегодня: *${today.length}* · 🟠 Ближайшие 3 дня: *${soon.length}*\n👷 Без ответственного: *${noAssign.length}*\n`;
    if (active.length === 0) s += '\n😌 Все обращения закрыты. Отличная работа!'; return s;
}
async function sendSummaryNow(chatId) { await bot.sendMessage(chatId, await buildSummaryText(), { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '📋 Открыть список активных', callback_data: 'list:active' }]] } }); }

async function checkStale() {
    try {
        const now = moscowNow(); if (now.hour !== 9) return; const kind = `stale_daily_${now.date}`;
        const { rows: logged } = await pool.query('SELECT 1 FROM tg_reminder_log WHERE ticket_id = $1 AND kind = $2', ['__system__', kind]); if (logged.length) return;
        const { rows } = await pool.query('SELECT ticket_id, payload FROM tg_tickets_cache'); const problematic = [];
        for (const r of rows) {
            const p = r.payload; if (p.status !== 'open' && p.status !== 'in_progress') continue;
            const daysToDeadline = p.deadline ? daysLeft(p.deadline) : null; const ageDays = Math.floor((Date.now() - new Date(p.createdAt)) / DAY);
            if (daysToDeadline !== null && daysToDeadline >= 0 && daysToDeadline <= 3) problematic.push(`⏳ *Подходит срок* (осталось ${daysToDeadline} дн.)\n🎫 «${esc(p.subject)}» (👷 ${esc(p.assignee) || 'не назначен'})`);
            else if (!p.assignee && !p.deadline && ageDays >= 3) problematic.push(`⚠️ *Требует внимания* (нет ответственного и срока, висит ${ageDays} дн.)\n🎫 «${esc(p.subject)}» от ${esc(p.username)}`);
        }
        if (problematic.length > 0) {
            await bot.sendMessage(CHANNEL, `🚨 *ОТЧЁТ: ПРОБЛЕМНЫЕ ТИКЕТЫ*\n\n${problematic.slice(0, 15).join('\n\n')}${problematic.length > 15 ? `\n\n_...и ещё ${problematic.length - 15} тикетов_` : ''}`, { parse_mode: 'Markdown' });
            await pool.query('INSERT INTO tg_reminder_log (ticket_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING', ['__system__', kind]);
        }
    } catch (e) { console.error('checkStale error:', e.message); }
}
async function checkDailySummary() {
    try {
        const now = moscowNow(); if (now.hour < SUMMARY_HOUR) return; const kind = `daily_${now.date}`;
        const { rows: logged } = await pool.query('SELECT 1 FROM tg_reminder_log WHERE ticket_id = $1 AND kind = $2', ['__system__', kind]); if (logged.length) return;
        await bot.sendMessage(CHANNEL, await buildSummaryText(), { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '📋 Открыть список активных', callback_data: 'list:active' }]] } });
        await pool.query('INSERT INTO tg_reminder_log (ticket_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING', ['__system__', kind]);
    } catch (e) { console.error('daily summary error:', e.message); }
}

// Проверка согласованных отгулов на сегодня (напоминалка руководству)
async function checkAbsentEmployees() {
    try {
        const now = moscowNow();
        // Расширенное окно: 8:00–12:00 (чтобы не пропускать при перезагрузке сервера)
        if (now.hour < 8 || now.hour >= 12) return;
        
        const kind = `absent_daily_${now.date}`;
        const { rows: logged } = await pool.query('SELECT 1 FROM tg_reminder_log WHERE ticket_id = $1 AND kind = $2', ['__system__', kind]);
        if (logged.length) return; // Уже отправляли сегодня

        let absentees = [];
        try {
            // 🆕 Таймаут 10 секунд: если API молчит — не зависаем, пропускаем цикл
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 10000);
            let res;
            try {
                res = await fetch(`${process.env.SHOP_API_BASE || 'http://192.168.1.81:5000'}/api/statements/all-active-today`, { signal: controller.signal });
            } finally {
                clearTimeout(timer);
            }
            if (res.ok) {
                absentees = await res.json();
            } else {
                console.warn(`[ABSENT] API вернул ${res.status}`);
                return;
            }
        } catch (e) {
            console.error('Ошибка получения списка отсутствующих:', e.message);
            return;
        }

        // Даже если никого нет — логируем, чтобы не спамить проверками
        if (absentees.length === 0) {
            await pool.query('INSERT INTO tg_reminder_log (ticket_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING', ['__system__', kind]);
            console.log(`[ABSENT] Никого нет на ${now.date}, помечено как отправлено`);
            return;
        }

        // Группируем по должностям для читаемости
        const grouped = {};
        absentees.forEach(a => {
            const pos = ROLE_TO_POSITION_PRINT[a.role] || a.role || 'Сотрудник';
            if (!grouped[pos]) grouped[pos] = [];
            grouped[pos].push({
                name: a.username,
                partLabel: statementDayPartLabel(a)
            });
        });

        let text = `🚫 *ОТСУТСТВУЮЩИЕ НА СЕГОДНЯ*\n\n`;
        Object.entries(grouped).forEach(([pos, people]) => {
            text += `*${pos}:*\n`;
            people.forEach(p => {
                const suffix = p.partLabel ? ` 🕐 ${p.partLabel}` : ' _(весь день)_';
                text += `• ${esc(p.name)}${suffix}\n`;
            });
            text += `\n`;
        });
        
        text += `_Проверьте замену и распределение задач._`;

        await bot.sendMessage(STATEMENT_CHANNEL, text, { parse_mode: 'Markdown' });
        
        await pool.query('INSERT INTO tg_reminder_log (ticket_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING', ['__system__', kind]);
        console.log(`✅ Уведомление об отсутствующих отправлено в STATEMENT_CHANNEL (${absentees.length} чел.)`);

    } catch (e) {
        console.error('checkAbsentEmployees error:', e.message);
    }
}

bot.onText(/\/admin_add/, async (msg) => {
    if (!(await isAdmin(msg.from.id))) return bot.sendMessage(msg.chat.id, '⛔ У вас нет прав.');
    const parts = msg.text.split(' '); if (parts.length < 2) return bot.sendMessage(msg.chat.id, '📝 Использование: `/admin_add <user_id> [имя]`', { parse_mode: 'Markdown' });
    const newAdminId = parseInt(parts[1], 10); if (isNaN(newAdminId)) return bot.sendMessage(msg.chat.id, '❌ Неверный формат ID.');
    await addAdmin(newAdminId, parts.slice(2).join(' ') || 'Админ');
    bot.sendMessage(msg.chat.id, `✅ Пользователь (ID: \`${newAdminId}\`) добавлен.`, { parse_mode: 'Markdown' });
});
bot.onText(/\/admin_remove/, async (msg) => {
    if (!(await isAdmin(msg.from.id))) return bot.sendMessage(msg.chat.id, '⛔ У вас нет прав.');
    const parts = msg.text.split(' '); if (parts.length < 2) return bot.sendMessage(msg.chat.id, '📝 Использование: `/admin_remove <user_id>`', { parse_mode: 'Markdown' });
    const removeId = parseInt(parts[1], 10); if (isNaN(removeId)) return bot.sendMessage(msg.chat.id, '❌ Неверный формат ID.');
    if (removeId === msg.from.id) return bot.sendMessage(msg.chat.id, '⚠️ Вы не можете удалить сами себя.');
    await removeAdmin(removeId); bot.sendMessage(msg.chat.id, `✅ Пользователь с ID \`${removeId}\` удалён.`, { parse_mode: 'Markdown' });
});
bot.onText(/\/admins/, async (msg) => {
    if (!(await isAdmin(msg.from.id))) return bot.sendMessage(msg.chat.id, '⛔ У вас нет прав.');
    const admins = await getAdmins(); if (admins.length === 0) return bot.sendMessage(msg.chat.id, '📋 Список администраторов пуст.');
    let text = '👥 *Список администраторов:*\n\n'; admins.forEach((a, i) => { text += `${i + 1}. *${esc(a.username)}* (ID: \`${a.user_id}\`)\n`; });
    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
});

const replyWait = new Map();
bot.on('callback_query', async (q) => {
    const d = q.data; const userId = q.from.id;

    // 🆕 Rate-limit: не чаще 1 нажатия в 400мс на пользователя (защита от 429)
    const nowCb = Date.now();
    const lastCb = lastCallbackAt.get(userId) || 0;
    if (nowCb - lastCb < CALLBACK_MIN_INTERVAL_MS) {
        return bot.answerCallbackQuery(q.id, { text: '⏳ Секунду…' }).catch(() => {});
    }
    lastCallbackAt.set(userId, nowCb);

    try {
        if (d.startsWith('mts_pri:')) {
            const dialog = mtsDialogState.get(q.from.id); if (!dialog) return bot.answerCallbackQuery(q.id, { text: 'Диалог устарел.', show_alert: true });
            dialog.data.priority = d.split(':')[1]; dialog.data.deadline = new Date(Date.now() + MTS_PRIORITIES[dialog.data.priority].days * DAY).toISOString(); dialog.step = 'photo';
            await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {});
            await bot.sendMessage(q.from.id, '📷 *Прикрепите фото* или напишите /skip.', { parse_mode: 'Markdown' });
            return bot.answerCallbackQuery(q.id);
        }
        if (d === 'mts_send') {
            const dialog = mtsDialogState.get(q.from.id); if (!dialog) return bot.answerCallbackQuery(q.id, { text: 'Диалог устарел.', show_alert: true });
            await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', ['create_mts_request', `mts_${Date.now()}`, JSON.stringify({ ...dialog.data, initiatorName: dialog.initiatorName, initiatorUsername: dialog.initiatorUsername, initiatorId: q.from.id }), userNameFromTelegram(q.from)]);
            mtsDialogState.delete(q.from.id); await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {});
            await bot.sendMessage(q.from.id, '✅ *Заявка отправлена!*', { parse_mode: 'Markdown' }); return bot.answerCallbackQuery(q.id, { text: 'Заявка создана' });
        }
        if (d === 'mts_cancel') { mtsDialogState.delete(q.from.id); await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {}); await bot.sendMessage(q.from.id, '❌ Отменено'); return bot.answerCallbackQuery(q.id); }
        
        if (d.startsWith('mts_approve:') || d.startsWith('mts_reject:')) {
            const requestId = d.split(':')[1]; if (!(await isAdmin(q.from.id))) return bot.answerCallbackQuery(q.id, { text: '⛔ Только руководство', show_alert: true });
            if (d.startsWith('mts_approve:')) {
                await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', ['update_mts_status', requestId, JSON.stringify({ status: 'approved', approvedBy: userNameFromTelegram(q.from) }), userNameFromTelegram(q.from)]);
                return bot.answerCallbackQuery(q.id, { text: '✅ Согласовано' });
            } else {
                mtsRejectState.set(q.from.id, requestId); await bot.sendMessage(q.from.id, '✍️ Укажите причину отклонения. Отмена: /cancel');
                return bot.answerCallbackQuery(q.id);
            }
        }
        if (d.startsWith('mts_start:') || d.startsWith('mts_done:') || d.startsWith('mts_close:')) {
            const [action, requestId] = d.split(':'); if (!(await canManageMts(q.from.id))) return bot.answerCallbackQuery(q.id, { text: '⛔ Нет прав', show_alert: true });
            const author = userNameFromTelegram(q.from); const statusMap = { mts_start: 'in_progress', mts_done: 'done', mts_close: 'closed' };
            const payload = { status: statusMap[action] }; if (statusMap[action] === 'in_progress') payload.assignedTo = author; if (statusMap[action] === 'done') payload.deliveredBy = author;
            await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', ['update_mts_status', requestId, JSON.stringify(payload), author]);
            return bot.answerCallbackQuery(q.id, { text: `Статус изменен` });
        }

        if (d.startsWith('toolreq_approve:') || d.startsWith('toolreq_reject:')) {
            const [action, id] = d.split(':'); const act = action === 'toolreq_approve' ? 'tool_request_approve' : 'tool_request_reject';
            await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', [act, id, '', userNameFromTelegram(q.from)]);
            return bot.answerCallbackQuery(q.id, { text: action === 'toolreq_approve' ? '✅ Одобрено' : '❌ Отклонено' });
        }

        // ОБРАБОТКА РЕШЕНИЙ ПО ЗАЯВЛЕНИЯМ НА ОТСУТСТВИЕ
        if (d.startsWith('stmt_approve:') || d.startsWith('stmt_reject:')) {
            const [action, stmtId] = d.split(':');
            if (!(await canApproveStatement(q.from.id))) return bot.answerCallbackQuery(q.id, { text: '⛔ У вас нет прав на согласование заявлений.', show_alert: true });
            const author = userNameFromTelegram(q.from);
            if (action === 'stmt_approve') {
                await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', ['approve_statement', stmtId, JSON.stringify({ decision: 'approve' }), author]);
                return bot.answerCallbackQuery(q.id, { text: '✅ Заявление согласовано' });
            } else {
                stmtRejectState.set(q.from.id, stmtId);
                await bot.sendMessage(q.from.id, '✍️ Укажите причину отказа для заявления. Отмена: /cancel');
                return bot.answerCallbackQuery(q.id, { text: 'Введите причину отказа' });
            }
        }

        if (d.startsWith('status:') || d.startsWith('amenu:') || d.startsWith('assign:') || d.startsWith('dlmenu:') || d.startsWith('dl:')) {
            if (!(await canChangeStatus(userId))) return bot.answerCallbackQuery(q.id, { text: '⛔ У вас нет прав.', show_alert: true });
        }
        if (d.startsWith('status:')) { const [, id, status] = d.split(':'); await pool.query('INSERT INTO tg_commands (action, ticket_id, value) VALUES ($1, $2, $3)', ['status', id, status]); await bot.editMessageReplyMarkup(keyboard(id), { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {}); return bot.answerCallbackQuery(q.id, { text: `Статус: ${STATUS[status]}` }); }
        if (d.startsWith('amenu:')) { const id = d.split(':')[1]; return bot.editMessageReplyMarkup({ inline_keyboard: [...ASSIGNEES.map(n => [{ text: `👷 ${n}`, callback_data: `assign:${id}:${n}` }]), [{ text: '❌ Снять', callback_data: `assign:${id}:__clear__` }], [{ text: '◀️ Назад', callback_data: `back:${id}` }]] }, { chat_id: q.message.chat.id, message_id: q.message.message_id }); }
        if (d.startsWith('assign:')) { const [, id, who] = d.split(':'); await pool.query('INSERT INTO tg_commands (action, ticket_id, value) VALUES ($1, $2, $3)', ['assignee', id, who]); await bot.editMessageReplyMarkup(keyboard(id), { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {}); return bot.answerCallbackQuery(q.id, { text: who === '__clear__' ? 'Снято' : `Назначен: ${who}` }); }
        if (d.startsWith('dlmenu:')) { const id = d.split(':')[1]; return bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '📅 Сегодня', callback_data: `dl:${id}:0` }, { text: '📅 Завтра', callback_data: `dl:${id}:1` }], [{ text: '+3 дня', callback_data: `dl:${id}:3` }, { text: '+7 дней', callback_data: `dl:${id}:7` }], [{ text: '❌ Снять срок', callback_data: `dl:${id}:clear` }], [{ text: '◀️ Назад', callback_data: `back:${id}` }]] }, { chat_id: q.message.chat.id, message_id: q.message.message_id }); }
        if (d.startsWith('dl:')) { const [, id, days] = d.split(':'); const value = days !== 'clear' ? new Date(Date.now() + parseInt(days, 10) * DAY).toISOString() : ''; await pool.query('INSERT INTO tg_commands (action, ticket_id, value) VALUES ($1, $2, $3)', ['deadline', id, value]); await bot.editMessageReplyMarkup(keyboard(id), { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {}); return bot.answerCallbackQuery(q.id, { text: days === 'clear' ? 'Срок снят' : 'Срок установлен' }); }
        if (d.startsWith('reply:')) { replyWait.set(q.from.id, d.split(':')[1]); await bot.sendMessage(q.from.id, '✍️ Напишите ответ. Отмена: /cancel'); return bot.answerCallbackQuery(q.id, { text: 'Пиши ответ' }); }
        if (d.startsWith('back:')) { return bot.editMessageReplyMarkup(keyboard(d.split(':')[1]), { chat_id: q.message.chat.id, message_id: q.message.message_id }); }
        if (d.startsWith('ticket:')) {
            const id = d.split(':')[1]; const { rows } = await pool.query('SELECT payload FROM tg_tickets_cache WHERE ticket_id = $1', [id]);
            if (!rows || !rows[0]) return bot.answerCallbackQuery(q.id, { text: '⚠️ Тикет не найден' });
            await bot.sendMessage(q.from.id, buildText(rows[0].payload), { parse_mode: 'Markdown', reply_markup: keyboard(id) }).catch(() => { bot.sendMessage(q.from.id, buildText(rows[0].payload).replace(/[*_\\]/g, ''), { reply_markup: keyboard(id) }); });
            return bot.answerCallbackQuery(q.id);
        }
        if (d.startsWith('list:')) { await listToChat(q.from.id, d.split(':')[1]); return bot.answerCallbackQuery(q.id, { text: '📨 Список отправлен' }); }
    } catch (e) { console.error('callback_query error:', e.message); bot.answerCallbackQuery(q.id, { text: '⚠️ Ошибка' }).catch(() => {}); }
});

bot.onText(/\/start/, (msg) => { bot.sendMessage(msg.chat.id, `👋 Привет, *${esc(msg.from.first_name)}!*`, { parse_mode: 'Markdown', reply_markup: mainKeyboard }); });
bot.onText(/\/(tickets|menu)/, (msg) => listToChat(msg.chat.id, 'active'));
bot.onText(/\/overdue/, (msg) => listToChat(msg.chat.id, 'overdue'));
bot.onText(/\/summary/, (msg) => sendSummaryNow(msg.chat.id));
bot.onText(/\/mts/, async (msg) => { await startMtsDialog(msg); });

bot.on('message', async (msg) => {
    if (!msg.from) return;

    // Обработка отклонения заявки МТС
    const rejectRequestId = mtsRejectState.get(msg.from.id);
    if (rejectRequestId) {
        if (!msg.text) return; if (msg.text === '/cancel') { mtsRejectState.delete(msg.from.id); return bot.sendMessage(msg.from.id, 'Отмена'); }
        // 🆕 try-catch: сбой БД не рвёт обработчик и не оставляет пользователя в «висячем» состоянии
        try {
            await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', ['update_mts_status', rejectRequestId, JSON.stringify({ status: 'rejected', rejectReason: msg.text }), userNameFromTelegram(msg.from)]);
            mtsRejectState.delete(msg.from.id); return bot.sendMessage(msg.from.id, '❌ Заявка отклонена');
        } catch (e) {
            console.error('MTS reject error:', e.message);
            mtsRejectState.delete(msg.from.id);
            return bot.sendMessage(msg.from.id, '⚠️ Ошибка при отклонении, попробуйте ещё раз');
        }
    }

    // Обработка ввода причины отказа для ЗАЯВЛЕНИЯ
    const rejectStmtId = stmtRejectState.get(msg.from.id);
    if (rejectStmtId) {
        if (!msg.text) return; if (msg.text === '/cancel') { stmtRejectState.delete(msg.from.id); return bot.sendMessage(msg.from.id, 'Отмена'); }
        // 🆕 try-catch: аналогично MTS
        try {
            await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', ['approve_statement', rejectStmtId, JSON.stringify({ decision: 'reject', rejectReason: msg.text }), userNameFromTelegram(msg.from)]);
            stmtRejectState.delete(msg.from.id); return bot.sendMessage(msg.from.id, '❌ Заявление отклонено');
        } catch (e) {
            console.error('Statement reject error:', e.message);
            stmtRejectState.delete(msg.from.id);
            return bot.sendMessage(msg.from.id, '⚠️ Ошибка при отклонении, попробуйте ещё раз');
        }
    }

    const dialog = mtsDialogState.get(msg.from.id);
    if (dialog) {
        if (msg.text === '/cancel') { mtsDialogState.delete(msg.from.id); return bot.sendMessage(msg.from.id, '❌ Создание заявки отменено'); }
        if (msg.text === '/mts') return;
        const { step, data } = dialog;
        try {
            if (step === 'what_to_buy') { if (!msg.text || msg.text.length < 3) return bot.sendMessage(msg.from.id, '⚠️ Опишите подробнее.'); data.whatToBuy = msg.text.trim(); dialog.step = 'quantity'; return bot.sendMessage(msg.from.id, '🔢 *Шаг 2/5: Сколько нужно?*\nВведите число.', { parse_mode: 'Markdown' }); }
            if (step === 'quantity') { const qty = parseInt(msg.text, 10); if (isNaN(qty) || qty <= 0) return bot.sendMessage(msg.from.id, '⚠️ Введите число > 0.'); data.quantity = qty; data.unit = 'шт'; dialog.step = 'purpose'; return bot.sendMessage(msg.from.id, '📝 *Шаг 3/5: Для чего это нужно?*', { parse_mode: 'Markdown' }); }
            if (step === 'purpose') { if (!msg.text || msg.text.length < 3) return bot.sendMessage(msg.from.id, '⚠️ Опишите подробнее.'); data.purpose = msg.text.trim(); dialog.step = 'priority'; return bot.sendMessage(msg.from.id, '⏰ *Шаг 4/5: Выберите приоритет*', { parse_mode: 'Markdown', reply_markup: { inline_keyboard: Object.entries(MTS_PRIORITIES).map(([k, v]) => [{ text: v.label, callback_data: `mts_pri:${k}` }]) } }); }
            if (step === 'photo') {
                if (msg.photo && msg.photo.length > 0) { data.photoFileId = msg.photo[msg.photo.length - 1].file_id; dialog.step = 'confirm'; return sendMtsConfirmation(msg.from.id, dialog); }
                if (msg.text === '/skip') { dialog.step = 'confirm'; return sendMtsConfirmation(msg.from.id, dialog); }
                return bot.sendMessage(msg.from.id, '⚠️ Отправьте фото или напишите /skip.');
            }
        } catch (e) { console.error('MTS dialog error:', e.message); mtsDialogState.delete(msg.from.id); return bot.sendMessage(msg.from.id, '⚠️ Ошибка. Начните заново: /mts'); }
        return;
    }

    if (!msg.text) return; const t = msg.text.trim();
    if (t === '📋 Обращения') return listToChat(msg.chat.id, 'active');
    if (t === '🔴 Просроченные') return listToChat(msg.chat.id, 'overdue');
    if (t === '👷 Без ответственного') return listToChat(msg.chat.id, 'noassign');
    if (t === '☀️ Сводка') return sendSummaryNow(msg.chat.id);
    if (t === '🛒 Заявка МТС') return startMtsDialog(msg);
    if (t === '/cancel') { replyWait.delete(msg.from.id); return bot.sendMessage(msg.from.id, 'Отменено'); }

    const ticketId = replyWait.get(msg.from.id); if (!ticketId) return; replyWait.delete(msg.from.id);
    await pool.query('INSERT INTO tg_commands (action, ticket_id, value, author) VALUES ($1, $2, $3, $4)', ['response', ticketId, msg.text, userNameFromTelegram(msg.from)]);
    await bot.sendMessage(msg.from.id, '✅ Ответ поставлен в очередь');
});

(async () => {
    try {
        console.log('🚀 Инициализация пула PostgreSQL...');
        pool = new Pool({ 
            connectionString: process.env.PG_URI, 
            max: 10,
            idleTimeoutMillis: 60000,
            connectionTimeoutMillis: 20000
        });

        let connected = false;
        for (let i = 0; i < 5 && !connected; i++) {
            try {
                await pool.query('SELECT NOW()');
                connected = true;
                console.log(`✅ PostgreSQL подключён (попытка ${i + 1})`);
            } catch (err) {
                console.warn(`⚠️ Не удалось подключиться к PG (${err.message}), повтор через 2 сек...`);
                await new Promise(r => setTimeout(r, 2000));
            }
        }

        if (!connected) throw new Error('Не удалось установить стабильное соединение с PostgreSQL');

        await initDb();
        
        await bot.setMyCommands([
            { command: 'tickets', description: '📋 Активные обращения' },
            { command: 'summary', description: '☀️ Сводка дня' },
            { command: 'mts', description: '🛒 Заявка МТС' },
            { command: 'admins', description: '👥 Управление админами' }
        ]).catch(e => console.error('Ошибка установки команд:', e.message));

        console.log('🤖 Запуск циклов синхронизации...');
        
        setInterval(syncOutbox, 3000); 
        setInterval(checkDailySummary, 10 * 60 * 1000); 
        setInterval(checkStale, 10 * 60 * 1000);
        setInterval(checkAbsentEmployees, 10 * 60 * 1000); 

        setTimeout(() => { 
            checkDailySummary().catch(e => console.error('First Summary Fail:', e.message));
            checkStale().catch(e => console.error('First Stale Fail:', e.message));
            checkAbsentEmployees().catch(e => console.error('First Absent Fail:', e.message));
            syncOutbox().catch(e => console.error('First Sync Fail:', e.message));
        }, 5000);

        console.log('🟢 Бот полностью готов к работе');

    } catch (e) {
        console.error('❌ Критическая ошибка запуска бота:', e.message);
        process.exit(1);
    }
})();
