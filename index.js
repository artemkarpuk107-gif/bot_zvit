const { Bot, InputFile, GrammyError, HttpError } = require("grammy");
const { GoogleSpreadsheet } = require("google-spreadsheet");
const { JWT } = require("google-auth-library");
const axios = require("axios");
const Jimp = require("jimp");
const Tesseract = require("tesseract.js");
const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();
const bot = new Bot(process.env.BOT_TOKEN);

bot.catch((err) => {
    console.error(`Помилка апдейту ${err.ctx.update.update_id}:`, err.error);
});

let queue = [];
let isProcessing = false;

function normalize(d) {
    if (!d) return "";
    return String(d).split(/[-.]/).map(p => parseInt(p)).join('.');
}

function extractStats(text) {
    if (!text) return null;
    
    console.log("=== OCR RESULT ===");
    console.log(text);

    let lines = text.split('\n');
    let stats = { total: 0, afk: 0, reports: 0, kicks: 0, jails: 0, mutes: 0 };
    let foundTotal = false;

    // Допоміжна функція: дістає цифри ТІЛЬКИ після двокрапки
    const parseTimeLine = (lineText) => {
        let parts = lineText.split(/[:;]/);
        if (parts.length < 2) return { h: 0, m: 0 };
        
        // Працюємо лише з правою частиною (там де цифри)
        let values = parts.slice(1).join(' ').toLowerCase()
            .replace(/[oо]/g, '0')
            .replace(/[s]/g, '5')
            .replace(/[зЗ]/g, '3')
            .replace(/[ilі\]\|!]/g, '1');

        let nums = values.match(/\d+/g);
        if (!nums || nums.length === 0) return { h: 0, m: 0 };

        let h = parseInt(nums[0]);
        let m = nums.length > 1 ? parseInt(nums[1]) : 0;

        // Фікс "злипання" г -> 1 (наприклад 41 замість 4)
        if (h > 15 && (nums[0].endsWith('1') || nums[0].endsWith('7'))) {
            h = Math.floor(h / 10); 
        }
        
        if (h > 24) h = 0; // Захист від маразму

        return { h, m };
    };

    const getSimpleNum = (lineText) => {
        let parts = lineText.split(/[:;]/);
        if (parts.length < 2) return 0;
        let values = parts.slice(1).join(' ').toLowerCase()
            .replace(/[oо]/g, '0')
            .replace(/[зЗ]/g, '3')
            .replace(/[ilі\]\|!]/g, '1');
        let nums = values.match(/\d+/g);
        return nums ? parseInt(nums[0]) : 0;
    };

    for (let line of lines) {
        let lower = line.toLowerCase();
        
        if (/онлайн|online|загальн/i.test(lower)) {
            let res = parseTimeLine(lower);
            stats.total = (res.h * 60) + res.m;
            if (stats.total > 0) foundTotal = true;
        }
        else if (/пауз|пзуз|nay|nаy/i.test(lower)) {
            let res = parseTimeLine(lower);
            stats.afk = (res.h * 60) + res.m;
        }
        else if (/відповід|зверн/i.test(lower)) {
            stats.reports = getSimpleNum(lower);
        }
        else if (/відключ|сервер/i.test(lower)) {
            stats.kicks = getSimpleNum(lower);
        }
        else if (/посадж|язниц/i.test(lower)) {
            stats.jails = getSimpleNum(lower);
        }
        else if (/чат|mute|мут/i.test(lower)) {
            stats.mutes = getSimpleNum(lower);
        }
    }

    return foundTotal ? stats : null;
}



async function processQueue() {
    if (isProcessing || queue.length === 0) return;
    isProcessing = true;
    
    const task = queue.shift();
    try {
        await handleReport(task.ctx);
    } catch (e) {
        try {
            await task.ctx.reply(`⚠️ Помилка: ${e.message}`, { reply_to_message_id: task.ctx.message.message_id });
        } catch (err) {} 
    } finally {
        isProcessing = false;
        processQueue();
    }
}

bot.command("ping", (ctx) => ctx.reply("🏓 Понг!"));

bot.on("message:photo", (ctx) => {
    // Ігноруємо фото в групах
    if (ctx.chat.type !== "private") return;
    queue.push({ ctx });
    processQueue();
});

async function handleReport(ctx) {
    const caption = (ctx.message.caption || "").trim().split("\n");
    const adminNick = caption[0]?.trim();
    const userDate = caption[1]?.trim();

    if (!adminNick || !userDate) {
        return ctx.reply("❌ Підпиши фото (Нік і Дата в два рядки)!", { reply_to_message_id: ctx.message.message_id });
    }

    const statusMsg = await ctx.reply(`📡 Опрацьовую: ${adminNick}...`, { reply_to_message_id: ctx.message.message_id });

    try {
        const auth = new JWT({
            email: process.env.GOOGLE_EMAIL,
            key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
            scopes: ["https://www.googleapis.com/auth/spreadsheets"],
        });
        const doc = new GoogleSpreadsheet(process.env.SPREADSHEET_ID, auth);
        await doc.loadInfo();
        const sheet = doc.sheetsByTitle[process.env.SHEET_NAME];
        await sheet.loadCells(`A1:AZ${sheet.rowCount}`);

        let dateCol = -1;
        const targetNorm = normalize(userDate);
        for (let c = 6; c <= 12; c++) {
            if (normalize(sheet.getCell(6, c).formattedValue) === targetNorm) { dateCol = c; break; }
        }

        let adminRow = -1;
        for (let r = 7; r < sheet.rowCount; r++) {
            if (String(sheet.getCell(r, 2).value || "").toLowerCase().trim() === adminNick.toLowerCase()) { adminRow = r; break; }
        }

        if (dateCol === -1 || adminRow === -1) {
            return await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, `❌ Не знайдено в таблиці: ${adminNick} / ${userDate}`);
        }

        const file = await ctx.getFile();
        const photoUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
        const response = await axios.get(photoUrl, { responseType: 'arraybuffer' });
        
        const image = await Jimp.read(Buffer.from(response.data));
        const { width, height } = image.bitmap;
        
        // --- ПОВЕРНУТО ТВІЙ СТАРИЙ АЛГОРИТМ ---
        image.crop(Math.round(width * 0.22), Math.round(height * 0.15), Math.round(width * 0.56), Math.round(height * 0.7));
             
        image.scan(0, 0, image.bitmap.width, image.bitmap.height, function(x, y, idx) {
            let b = this.bitmap.data[idx + 2]; 
            let val = b;
            if (b > 160) val = 255;       
            else if (b < 100) val = 0;    
            
            this.bitmap.data[idx + 0] = val;     
            this.bitmap.data[idx + 1] = val;     
            this.bitmap.data[idx + 2] = val;     
        });

        image.invert()
             .scale(2.5, Jimp.RESIZE_CUBIC)
             .normalize();
        // --- КІНЕЦЬ ТВОГО АЛГОРИТМУ ---

        const processedBuffer = await image.getBufferAsync(Jimp.MIME_JPEG);
        const { data: { text: rawText } } = await Tesseract.recognize(processedBuffer, 'ukr+eng');
        const stats = extractStats(rawText);

        if (!stats || stats.total === 0) {
            return await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, `❌ Не зміг розпізнати час.`);
        }

        const netMins = Math.max(0, stats.total - stats.afk);
        
        // --- МАТЕМАТИКА БАЛІВ ---
        const totalPoints = Math.round(((netMins / 60) * 25) + ((stats.kicks + stats.jails + stats.mutes) * 2) + stats.reports);

        // --- PRISMA ---
        let dbStatus = "";
        try {
            await prisma.admin.update({
                where: { nickname: adminNick },
                data: { bal: { increment: totalPoints } }
            });
        } catch (dbError) {
            dbStatus = "\n⚠️ <i>Адміна не знайдено в БД Prisma</i>";
        }

        // --- GOOGLE TABLE ---
        sheet.getCell(adminRow, dateCol).value = netMins / 1440;
        sheet.getCell(adminRow, dateCol).userEnteredFormat = { numberFormat: { type: 'NUMBER', pattern: '[h]:mm' } };
        sheet.getCell(adminRow, dateCol + 8).value = stats.reports;

        const addNum = (r, c, val) => {
            const cell = sheet.getCell(r, c);
            cell.value = (Number(cell.value) || 0) + val;
            cell.userEnteredFormat = { numberFormat: { type: 'NUMBER', pattern: '0' } };
        };

        addNum(adminRow, 24, stats.kicks);
        addNum(adminRow, 25, stats.jails);
        addNum(adminRow, 26, stats.mutes);

        await sheet.saveUpdatedCells();
        
        const timeStr = `${Math.floor(netMins/60)}:${String(netMins%60).padStart(2, '0')}`;
        const afkStr = `${Math.floor(stats.afk/60)}г ${stats.afk%60}хв`;

        const finalMsg = `Внесено✅
Нік: ${adminNick}
Дата: ${userDate}

📩 Репорти: ${stats.reports}
⏱ Години (без АФК): ${timeStr}
⏳ АФК: ${afkStr}

👞 Кіки: ${stats.kicks}
⚖️ Джайли: ${stats.jails}
🔇 Мути: ${stats.mutes}
🏆 <b>Зароблено балів: ${totalPoints}</b>${dbStatus}`;
        
        await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, finalMsg, { parse_mode: "HTML" });

        // --- ЛОГУВАННЯ ---
        if (process.env.LOG_GROUP_ID) {
            try {
                await bot.api.sendMessage(
                    process.env.LOG_GROUP_ID, 
                    `Адміну <b>${adminNick}</b> нараховано ${totalPoints} балів за звіт ${userDate}`,
                    { message_thread_id: process.env.LOG_THREAD_ID || undefined, parse_mode: "HTML" }
                );
            } catch (lErr) {}
        }

    } catch (e) {
        await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, `⚠️ Помилка: ${e.message}`);
    }
}

process.once("SIGINT", () => bot.stop());
process.once("SIGTERM", () => bot.stop());
bot.start({ drop_pending_updates: true });










