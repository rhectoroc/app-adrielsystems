import cron from 'node-cron';
import axios from 'axios';
import { query } from '../db.js';
import OpenAI from 'openai';
import * as googleTTS from 'google-tts-api';
import * as googleService from './googleService.js';

/**
 * Automation Service
 * Handles scheduled WhatsApp notifications via Evolution API
 * Replaces n8n workflow "AvisosdeCobroAdrielssystems"
 */

const EVOLUTION_API_URL = process.env.EVOLUTION_API_URL || 'http://adrielssystems_evolution-api:8080';
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY;
const INSTANCE_NAME = process.env.EVOLUTION_INSTANCE_NAME || 'AdrielsSystems';

const TEMPLATES = {
    overdue: (data) => `⚠️ *AVISO DE MORA*
Hola estimado cliente *${data.client_name}*, te saludamos de Adriel's Systems.
Vemos que tu servicio *${data.service_name}* tiene un pago pendiente por:
💰 *${data.amount_due} ${data.currency}*
Tu servicio tiene más de ${data.days_overdue} días de retraso. Por favor regulariza tu situación para evitar cortes del servicio.
¡Muchas gracias!`,

    due_today: (data) => `📅 *¡Hola, ${data.client_name}! ¿Cómo va todo?* 😊

Te escribimos de Adriel's Systems para recordarte con mucho cariño que *hoy* es el día de vencimiento de tu servicio *${data.service_name}*. 

Sabemos que a veces el día a día nos mantiene ocupados, así que te pasamos los detalles para que puedas mantener tu cuenta al día fácilmente:

💰 *Monto a pagar:* ${data.amount_due} ${data.currency}
✨ *Estado:* Vence hoy

Si ya realizaste tu pago hace poquito, ¡muchísimas gracias! No necesitas hacer nada más, pronto se verá reflejado. ✅

Cualquier cosita que necesites o si tienes alguna duda, ¡aquí estamos para apoyarte! ¡Que tengas un resto de día fenomenal! 🚀`,

    upcoming: (data) => `🌟 *¡Hola, ${data.client_name}!* 🌟 

Te saludamos de Adriel's Systems, ¡esperamos que estés teniendo un día excelente! 😊

Te escribimos con mucho cariño para recordarte que el próximo pago de tu servicio *${data.service_name}* vencerá pronto. Queremos asegurarnos de que sigas disfrutando de todos sus beneficios sin interrupciones.

📝 *Detalles de tu cuenta:*
💰 *Monto:* ${data.amount_due} ${data.currency}
📅 *Fecha:* ${data.due_date}

Si ya realizaste tu pago, te agradecemos de corazón e ignorar este mensaje; pronto se verá reflejado en tu panel. ✅

Si tienes alguna duda o necesitas apoyo con tu pago, ¡aquí estamos para lo que necesites! 💬✨

*¡Muchas gracias por confiar en nosotros!*`
};

/**
 * Generic function to send a message via Evolution API
 */
export const sendMessage = async (number, text) => {
    if (!EVOLUTION_API_KEY) {
        throw new Error('EVOLUTION_API_KEY is not defined');
    }

    const cleanPhone = number.replace(/\D/g, '');
    const evolutionUrl = `${EVOLUTION_API_URL}/message/sendText/${INSTANCE_NAME}`;

    return axios.post(evolutionUrl, {
        number: cleanPhone,
        text: text,
        linkPreview: false
    }, {
        headers: {
            'apikey': EVOLUTION_API_KEY,
            'Content-Type': 'application/json'
        }
    });
};

/**
 * Sends an Image via Evolution API
 */
export const sendImage = async (number, base64OrUrl, caption = '', mimetype = 'image/png') => {
    if (!EVOLUTION_API_KEY) {
        throw new Error('EVOLUTION_API_KEY is not defined');
    }

    const cleanPhone = number.replace(/\D/g, '');
    const evolutionUrl = `${EVOLUTION_API_URL}/message/sendMedia/${INSTANCE_NAME}`;
    const cleanMedia = String(base64OrUrl).replace(/^data:image\/\w+;base64,/, '');

    return axios.post(evolutionUrl, {
        number: cleanPhone,
        mediatype: 'image',
        mimetype,
        caption,
        media: cleanMedia,
        fileName: 'eva-design.png'
    }, {
        headers: {
            'apikey': EVOLUTION_API_KEY,
            'Content-Type': 'application/json'
        }
    });
};

/**
 * Sends a Voice Note (Audio) via Evolution API using OpenAI TTS (with Google TTS fallback)
 */
export const sendVoiceNote = async (number, text) => {
    if (!EVOLUTION_API_KEY) {
        throw new Error('EVOLUTION_API_KEY is not defined');
    }

    const cleanPhone = number.replace(/\D/g, '');
    const evolutionUrl = `${EVOLUTION_API_URL}/message/sendWhatsAppAudio/${INSTANCE_NAME}`;

    let base64Audio = null;

    // 1. Try OpenAI TTS first (if key exists)
    if (process.env.OPENAI_API_KEY) {
        try {
            const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
            const mp3 = await openai.audio.speech.create({
                model: "tts-1",
                voice: "nova", // Highly realistic female voice
                input: text,
            });
            const buffer = Buffer.from(await mp3.arrayBuffer());
            base64Audio = `data:audio/mp3;base64,${buffer.toString('base64')}`;
            console.log('[Automation Service] Successfully generated Voice Note using OpenAI.');
        } catch (error) {
            console.warn('[Automation Service] OpenAI TTS failed (possibly no credits). Falling back to Google TTS...', error.message);
        }
    } else {
        console.warn('[Automation Service] No OPENAI_API_KEY found. Using Google TTS fallback.');
    }

    // 2. Fallback to Google TTS (Free) if OpenAI failed or is not configured
    if (!base64Audio) {
        try {
            const audioBase64Array = await googleTTS.getAllAudioBase64(text, {
                lang: 'es',
                slow: false,
                host: 'https://translate.google.com',
                splitPunct: ',.?'
            });
            
            // For WhatsApp voice notes, it's best to send the first chunk if it's short, or send multiple.
            // Since we just need the fallback to work, we'll use the first chunk.
            base64Audio = audioBase64Array[0].base64;
            // Note: google-tts-api returns base64 without the mime prefix, so we add it if needed, 
            // but Evolution API usually accepts raw base64 or prefixed. Let's prefix it to be safe.
            if (!base64Audio.startsWith('data:')) {
                base64Audio = `data:audio/mp3;base64,${base64Audio}`;
            }
            console.log('[Automation Service] Successfully generated Voice Note using Google TTS.');
        } catch (error) {
            console.error('[Automation Service] Google TTS Fallback also failed:', error);
            throw error; // If both fail, we throw so the agent falls back to Text Message
        }
    }

    // 3. Send the generated audio to WhatsApp
    try {
        await axios.post(evolutionUrl, {
            number: cleanPhone,
            audio: base64Audio,
            delay: 1000,
            encoding: true // Tells Evolution API to encode as Voice Note (PTT)
        }, {
            headers: {
                'apikey': EVOLUTION_API_KEY,
                'Content-Type': 'application/json'
            }
        });
        
        return { success: true };
    } catch (error) {
        console.error('[Automation Service] Error sending Voice Note through Evolution API:', error);
        throw error;
    }
};

/**
 * Main execution function
 */
export const runBillingNotifications = async () => {
    console.log('[Automation] Starting billing notification cycle...');
    
    if (!EVOLUTION_API_KEY) {
        console.error('[Automation] EVOLUTION_API_KEY is not defined. Skipping notifications.');
        return { error: 'API Key missing' };
    }

    try {
        // 1. Fetch pending notifications (Simulating /api/notifications/pending logic)
        const result = await query(`
            SELECT
                c.id as client_id,
                c.name as client_name,
                c.email,
                c.phone,
                s.name as service_name,
                -- Intelligent debt calculation (same as GET /api/clients)
                (
                    COALESCE(s.special_price, s.cost) * 
                    CASE 
                        WHEN s.expiration_date IS NULL THEN 1
                        WHEN CURRENT_DATE >= s.expiration_date THEN 
                            (EXTRACT(YEAR FROM AGE(CURRENT_DATE, s.expiration_date)) * 12 + EXTRACT(MONTH FROM AGE(CURRENT_DATE, s.expiration_date)) + 1)
                        ELSE 0
                    END
                ) as amount_due,
                s.currency,
                TO_CHAR(s.expiration_date, 'DD/MM/YYYY') as due_date,
                CASE 
                    WHEN (s.expiration_date + INTERVAL '5 days') < CURRENT_DATE THEN 'overdue'
                    ELSE 'due_today'
                END as notification_type,
                CASE 
                    WHEN (s.expiration_date + INTERVAL '5 days') < CURRENT_DATE THEN CURRENT_DATE - s.expiration_date
                    ELSE 0
                END as days_overdue
            FROM services s
            JOIN clients c ON s.client_id = c.id
            WHERE s.status = 'ACTIVE'
            AND c.is_active = true
            AND (
                -- Vencidos (Pasaron 5 días de gracia)
                (s.expiration_date + INTERVAL '5 days' < CURRENT_DATE)
                OR
                -- Vence hoy
                (s.expiration_date = CURRENT_DATE)
            )
            -- Avoid spamming: Only notify once per type per day if not already notified
            AND NOT EXISTS (
                SELECT 1 FROM notification_logs nl 
                WHERE nl.client_id = c.id 
                AND nl.type = CASE 
                    WHEN (s.expiration_date + INTERVAL '5 days') < CURRENT_DATE THEN 'overdue'
                    ELSE 'due_today'
                END
                AND DATE(nl.sent_at) = CURRENT_DATE
            )
        `);

        console.log(`[Automation] Found ${result.rows.length} pending notifications.`);

        let sentCount = 0;
        let errorCount = 0;
        const summaryLines = [];

        for (const record of result.rows) {
            const template = TEMPLATES[record.notification_type];
            if (!template) continue;

            const messageText = template(record);
            const typeLabel = record.notification_type === 'overdue' ? 'Vencido ⚠️' : record.notification_type === 'due_today' ? 'Vence Hoy 📅' : 'Próximo a Vencer 🌟';

            if (!record.phone) {
                console.warn(`[Automation] Client ${record.client_name} has no phone number. Skipping.`);
                summaryLines.push(`❌ *${record.client_name}* - Sin número telefónico`);
                continue;
            }

            try {
                // Send via Evolution API
                await sendMessage(record.phone, messageText);

                // Log success to DB
                await query(
                    'INSERT INTO notification_logs (client_id, type, channel, status, message_body) VALUES ($1, $2, $3, $4, $5)',
                    [record.client_id, record.notification_type, 'whatsapp', 'SENT', messageText]
                );

                sentCount++;
                summaryLines.push(`✅ *${record.client_name}* (${typeLabel})`);
                console.log(`[Automation] Notification sent to ${record.client_name} (${record.notification_type})`);
            } catch (err) {
                console.error(`[Automation] Error sending to ${record.client_name}:`, err.response?.data || err.message);
                errorCount++;
                summaryLines.push(`❌ *${record.client_name}* (${typeLabel}) - Error: ${err.message}`);
            }
        }

        // Send compiled report to El Jefe (Hector Ollarves)
        try {
            let reportText = '';
            if (summaryLines.length > 0) {
                reportText = `🤖 *EVA - Reporte de Cobros (Día de Cobro)* 🤖\n\n` +
                             `Hola Jefe, he completado el ciclo de notificaciones automáticas de cobro del día ${new Date().getDate()} de este mes:\n\n` +
                             summaryLines.join('\n') + `\n\n` +
                             `📈 *Resumen total:* ${sentCount} enviados con éxito, ${errorCount} errores.`;
            } else {
                reportText = `🤖 *EVA - Reporte de Cobros (Día de Cobro)* 🤖\n\n` +
                             `Hola Jefe, he revisado las cuentas el día ${new Date().getDate()} y todos los servicios activos se encuentran al día. ✨ ¡No fue necesario enviar notificaciones de cobro hoy!`;
            }
            
            await sendMessage('584140108030', reportText);
            console.log('[Automation] Summary report successfully sent to El Jefe.');
        } catch (reportErr) {
            console.error('[Automation] Failed to send summary report to El Jefe:', reportErr.message);
        }

        return { sent: sentCount, errors: errorCount };

    } catch (error) {
        console.error('[Automation] Critical error in notification cycle:', error);
        return { error: error.message };
    }
};

/**
 * Returns true if today is the first or last day of the current month (Venezuela time).
 */
const isBillingDay = () => {
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Caracas' }));
    const day = now.getDate();

    // Check first day of month
    if (day === 1) return true;

    // Check last day of month: tomorrow is a different month
    const tomorrow = new Date(now);
    tomorrow.setDate(day + 1);
    return tomorrow.getMonth() !== now.getMonth();
};

/**
 * Fetch Current BCV Exchange Rate and save to database
 */
export const fetchAndSaveBCVRate = async () => {
    try {
        const res = await axios.get('https://rates.dolarvzla.com/bcv/current.json');
        if (res.data && res.data.current && res.data.current.usd) {
            const rate = parseFloat(res.data.current.usd);
            await query(`
                INSERT INTO exchange_rates_history (date, rate_ves, source) 
                VALUES (CURRENT_DATE, $1, 'BCV')
                ON CONFLICT (date) DO UPDATE SET rate_ves = EXCLUDED.rate_ves
            `, [rate]);
            console.log(`[Automation] BCV rate saved for today: ${rate}`);
        }
    } catch (err) {
        console.error('[Automation] Error fetching/saving BCV rate:', err.message);
    }
};

/**
 * Process due EVA scheduled reminders
 */
export const processDueReminders = async () => {
    try {
        const due = await query(`
            SELECT id, target_jid, message
            FROM eva_reminders
            WHERE status = 'PENDING' AND remind_at <= NOW()
            ORDER BY remind_at ASC
        `);

        for (const rem of due.rows) {
            try {
                await sendMessage(rem.target_jid, `⏰ *RECORDATORIO DE EVA*\n\n${rem.message}`);
                await query("UPDATE eva_reminders SET status = 'SENT' WHERE id = $1", [rem.id]);
            } catch (sendErr) {
                console.error(`[Automation] Failed sending reminder ${rem.id}:`, sendErr.message);
            }
        }
    } catch (err) {
        if (!err.message?.includes('does not exist')) {
            console.error('[Automation] Error checking due reminders:', err.message);
        }
    }
};

/**
 * Send daily 8:05 AM Executive Briefing to El Jefe
 */
export const sendDailyExecutiveBriefing = async () => {
    try {
        const rateRes = await query("SELECT rate_ves FROM exchange_rates_history ORDER BY date DESC LIMIT 1");
        const bcvRate = rateRes.rows[0]?.rate_ves || 'N/D';

        const dueServicesRes = await query(`
            SELECT c.name AS client_name, s.name AS service_name, s.expiration_date
            FROM services s
            JOIN clients c ON c.id = s.client_id
            WHERE s.status = 'ACTIVE' AND c.is_active = true
              AND s.expiration_date <= CURRENT_DATE + INTERVAL '3 days'
            ORDER BY s.expiration_date ASC
            LIMIT 10
        `);

        const pendingApprovalsRes = await query("SELECT COUNT(*)::INT AS cnt FROM payment_approvals WHERE status = 'PENDING'");
        const pendingApprovals = pendingApprovalsRes.rows[0]?.cnt || 0;

        let calendarLines = [];
        try {
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);
            const endOfDay = new Date();
            endOfDay.setHours(23, 59, 59, 999);
            const events = await googleService.listCalendarEvents('JEFE', startOfDay.toISOString(), endOfDay.toISOString());
            if (Array.isArray(events) && events.length > 0) {
                calendarLines = events.slice(0, 5).map(e => `• ${e.summary || 'Reunión'} (${(e.start?.dateTime || e.start?.date || '').slice(11, 16) || 'Todo el día'})`);
            }
        } catch (_) { }

        const dueLines = dueServicesRes.rows.map(r => {
            const d = r.expiration_date ? new Date(r.expiration_date).toISOString().split('T')[0] : 'N/D';
            return `• *${r.client_name}* (${r.service_name}) — vence ${d}`;
        });

        const briefing = [
            `☀️ *Buenos días, Jefe. Briefing Ejecutivo de EVA*`,
            `💱 *Tasa BCV:* ${bcvRate} VES/USD`,
            `🧾 *Pagos por aprobar:* ${pendingApprovals}`,
            calendarLines.length > 0 ? `\n📅 *Agenda de hoy:*\n${calendarLines.join('\n')}` : `\n📅 *Agenda de hoy:* Sin reuniones registradas`,
            dueLines.length > 0 ? `\n⚠️ *Servicios vencidos o por vencer (≤3 días):*\n${dueLines.join('\n')}` : `\n✅ *Cobranza:* Sin servicios críticos en los próximos 3 días`
        ].join('\n');

        await sendMessage('584140108030', briefing);
        console.log('[Automation] Daily executive briefing sent to El Jefe.');
    } catch (err) {
        console.error('[Automation] Error sending daily briefing:', err.message);
    }
};

/**
 * Initialize Cron Job
 */
export const initAutomation = () => {
    // Run daily at 9:00 AM Venezuela time, but only execute on the 1st and last day of each month.
    cron.schedule('0 9 * * *', async () => {
        if (!isBillingDay()) {
            console.log('[Automation] Skipping — today is not a billing day (1st or last day of month).');
            return;
        }
        console.log('[Automation] Billing day detected — starting notification cycle.');
        await runBillingNotifications();
    }, {
        scheduled: true,
        timezone: "America/Caracas"
    });

    // El BCV publica sus actualizaciones de martes a viernes después de las 6:00 PM.
    // El monto publicado el viernes es la tasa del lunes.
    // Para asegurar tener siempre la tasa correcta, consultamos a las 8 AM, 1 PM y 7 PM todos los días.
    cron.schedule('0 8,13,19 * * *', async () => {
        console.log('[Automation] Fetching daily BCV rate...');
        await fetchAndSaveBCVRate();
    }, {
        scheduled: true,
        timezone: "America/Caracas"
    });

    // Daily executive briefing at 8:05 AM Venezuela time
    cron.schedule('5 8 * * *', async () => {
        await sendDailyExecutiveBriefing();
    }, {
        scheduled: true,
        timezone: "America/Caracas"
    });

    // Check scheduled EVA reminders every minute
    cron.schedule('* * * * *', async () => {
        await processDueReminders();
    }, {
        scheduled: true,
        timezone: "America/Caracas"
    });

    // Also fetch it right now on startup to ensure we have a rate for today
    fetchAndSaveBCVRate();

    console.log('[Automation] Notification service initialized (Billing days: 1st/last day, BCV: 8AM/1PM/7PM, Briefing: 8:05AM, Reminders: every min)');
};
