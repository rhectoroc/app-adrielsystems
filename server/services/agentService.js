import axios from 'axios';
import { query } from '../db.js';
import { sendMessage, sendVoiceNote, sendImage, runBillingNotifications } from './automationService.js';
import * as googleService from './googleService.js';
import fs from 'fs';
import path from 'path';

/**
 * AI Agent Service
 * Replaces the complete n8n workflow "AgentesAdrielsSystems" inside the app.
 * Handles client routing, debouncing, LLM agent loop, receipt verification via Gemini, 
 * and Google Workspace integration (Gmail, Calendar, Tasks) for admin users.
 */

const EVOLUTION_API_URL = process.env.EVOLUTION_API_URL || 'http://adrielssystems_evolution-api:8080';
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY;
const INSTANCE_NAME = process.env.EVOLUTION_INSTANCE_NAME || 'AdrielsSystems';

const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

// Buffer to debounce consecutive client messages
const messageBuffers = new Map();
const DEBOUNCE_TIME = 7000; // 7 seconds

// Human Takeover: temporarily pause bot auto-replies for specific client phones
const pausedClients = new Map(); // cleanPhone -> expiresAtMs

// Defined Admin Phone Numbers
const ADMINS = {
    EL_JEFE: '584140108030@s.whatsapp.net'  // Hector Ollarves
};

/**
 * Main Webhook Entrance for Evolution API
 */
export const handleIncomingWebhook = async (req, res) => {
    try {
        const body = req.body;
        console.log('[Agent Service] Webhook received:', JSON.stringify(body, null, 2));

        if (!body || !body.data) {
            return res.status(200).json({ status: 'ignored', reason: 'No data' });
        }

        const data = body.data;
        const key = data.key;

        if (!key) {
            return res.status(200).json({ status: 'ignored', reason: 'No key' });
        }

        // 1. Ignore self-sent messages
        if (key.fromMe === true) {
            return res.status(200).json({ status: 'ignored', reason: 'fromMe is true' });
        }

        const remoteJid = key.remoteJid;
        const remoteJidAlt = key.remoteJidAlt || remoteJid;
        const pushName = data.pushName || 'Usuario';
        const messageType = data.messageType || 'conversation';
        const sessionId = remoteJid.replace(/\D/g, '');

        let isAudio = false;
        let messageText = '';
        if (messageType === 'conversation') {
            messageText = data.message?.conversation || '';
        } else if (messageType === 'extendedTextMessage') {
            messageText = data.message?.extendedTextMessage?.text || '';
        } else if (messageType === 'imageMessage') {
            messageText = data.message?.imageMessage?.caption || '';
        } else if (messageType === 'audioMessage' || messageType === 'ptvMessage') {
            isAudio = true;
            const messageId = key.id;
            console.log(`[Agent Service] Fetching audio base64 for message: ${messageId}`);

            let base64Audio = data?.message?.audioMessage?.base64 || data?.message?.ptvMessage?.base64 || data?.base64;
            let mimeType = data?.message?.audioMessage?.mimetype || data?.message?.ptvMessage?.mimetype || 'audio/ogg';

            if (!base64Audio) {
                try {
                    const evolutionUrl = `${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${INSTANCE_NAME}`;
                    const response = await axios.post(evolutionUrl, { message: data }, {
                        headers: { 'apikey': EVOLUTION_API_KEY, 'Content-Type': 'application/json' }
                    });
                    base64Audio = response.data?.base64 || response.data?.data?.base64;
                } catch (postErr) {
                    try {
                        const evolutionUrlV1 = `${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${INSTANCE_NAME}/${messageId}`;
                        const response = await axios.get(evolutionUrlV1, {
                            headers: { 'apikey': EVOLUTION_API_KEY }
                        });
                        base64Audio = response.data?.base64 || response.data?.data?.base64;
                    } catch (e) { }
                }
            }

            if (base64Audio) {
                console.log('[Agent Service] Sending audio to Gemini for transcription...');
                const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`;
                const prompt = `Transcribe exactamente el siguiente mensaje de voz al español sin agregar comentarios ni justificaciones. Escribe solo lo que escuches.`;

                const geminiPayload = {
                    contents: [
                        {
                            parts: [
                                { text: prompt },
                                {
                                    inlineData: {
                                        mimeType: mimeType.split(';')[0],
                                        data: base64Audio
                                    }
                                }
                            ]
                        }
                    ]
                };

                try {
                    const geminiResponse = await axios.post(geminiUrl, geminiPayload, {
                        headers: { 'Content-Type': 'application/json' }
                    });
                    const transcript = geminiResponse.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
                    messageText = transcript.trim();
                    console.log(`[Agent Service] Audio transcribed: "${messageText}"`);
                } catch (geminiErr) {
                    console.error('[Agent Service] Error transcribing audio:', geminiErr.message);
                }
            }
        }

        console.log(`[Agent Service] Message from ${remoteJidAlt} (${pushName}): [${messageType}] "${messageText}"`);

        // Check if Admin (supports both @s.whatsapp.net and @lid formats)
        const adminNumbers = Object.values(ADMINS).map(jid => jid.replace(/\D/g, ''));
        const isAdmin = [remoteJid, remoteJidAlt].some(jid =>
            jid && (Object.values(ADMINS).includes(jid) || adminNumbers.includes(jid.replace(/\D/g, '')))
        );
        const adminReplyJid = ADMINS.EL_JEFE;

        // 2. Handle Admin immediately (no debouncing needed)
        if (isAdmin) {
            const roleName = 'EL_JEFE';
            if (messageType === 'imageMessage') {
                const messageId = key.id;
                await processAdminImage(adminReplyJid, messageId, messageText, roleName, pushName, data);
                return res.status(200).json({ status: 'processed', type: 'admin_image' });
            }
            await processAdminMessage(roleName, adminReplyJid, messageText, pushName, isAudio);
            return res.status(200).json({ status: 'processed', type: 'admin' });
        }

        // 3. Handle Regular Client (skip if paused by Admin takeover)
        const cleanClientPhone = remoteJid.replace(/\D/g, '');
        const pausedUntil = pausedClients.get(cleanClientPhone);
        if (pausedUntil && Date.now() < pausedUntil) {
            console.log(`[Agent Service] Bot paused for ${cleanClientPhone} (human takeover). Skipping auto-reply.`);
            return res.status(200).json({ status: 'paused', reason: 'Human takeover active' });
        }

        if (messageType === 'imageMessage') {
            // Retrieve media base64 from Evolution API and check receipt
            const messageId = key.id;
            await processClientImage(remoteJid, messageId, pushName, data);
            return res.status(200).json({ status: 'processed', type: 'client_image' });
        }

        // Debounce Text Messages
        if (messageText.trim() === '') {
            return res.status(200).json({ status: 'ignored', reason: 'empty text' });
        }

        // Clear existing buffer timeout for this sender
        if (messageBuffers.has(remoteJid)) {
            const existing = messageBuffers.get(remoteJid);
            clearTimeout(existing.timeout);
            existing.messages.push(messageText);
            if (isAudio) existing.isAudio = true;

            // Set new timeout
            existing.timeout = setTimeout(() => {
                triggerClientResponse(remoteJid, pushName);
            }, DEBOUNCE_TIME);

            console.log(`[Agent Service] Appended text to buffer for ${remoteJid}. Buffer length: ${existing.messages.length}`);
        } else {
            const buffer = {
                messages: [messageText],
                isAudio: isAudio,
                timeout: setTimeout(() => {
                    triggerClientResponse(remoteJid, pushName);
                }, DEBOUNCE_TIME)
            };
            messageBuffers.set(remoteJid, buffer);
            console.log(`[Agent Service] Created new message buffer for ${remoteJid}`);
        }

        return res.status(200).json({ status: 'buffered' });
    } catch (error) {
        console.error('[Agent Service] Error in webhook handler:', error);
        return res.status(500).json({ status: 'error', message: error.message });
    }
};

/**
 * Trigger Debounced Client Chat Response
 */
const triggerClientResponse = async (remoteJid, pushName) => {
    const buffer = messageBuffers.get(remoteJid);
    if (!buffer) return;

    messageBuffers.delete(remoteJid); // Clear buffer

    const combinedMessage = buffer.messages.join('\n');
    console.log(`[Agent Service] Triggering response for ${remoteJid}. Grouped input:\n"${combinedMessage}"`);

    try {
        const phone = remoteJid.replace(/\D/g, '');
        const sessionId = phone;

        // Save User Message to History
        await query(
            'INSERT INTO conversations (session_id, sender, message_content) VALUES ($1, $2, $3)',
            [sessionId, 'user', combinedMessage]
        );

        // 1. Context Enrichment
        const clientContext = await getClientContext(phone);

        // 2. Chat History
        const historyRows = await query(
            'SELECT sender, message_content FROM conversations WHERE session_id = $1 ORDER BY timestamp DESC LIMIT 10',
            [sessionId]
        );
        const history = historyRows.rows.reverse().map(h => ({
            role: h.sender === 'user' ? 'user' : 'assistant',
            content: h.message_content
        }));

        // 3. System Prompt setup
        const nowCaracas = new Date().toLocaleString('es-VE', { timeZone: 'America/Caracas' });
        const systemMessage = `==IDENTIDAD
Eres Eva, asistente virtual de Adriel's Systems ("Soluciones a tu medida"). Eres inteligente, empática y muy resolutiva. Responde siempre de forma natural, breve y directa (máximo 3-4 líneas).

CONTEXTO EN TIEMPO REAL (Hora de Venezuela: ${nowCaracas})
Es cliente registrado: ${clientContext.cliente_existe ? 'SÍ' : 'NO'}
Nombre en contacto: ${pushName}
${clientContext.cliente_existe ? `Detalles de Contrato:
- Cliente ID: ${clientContext.client_id}
- Nombre en base de datos: ${clientContext.client_name}
- Email: ${clientContext.email}
- Servicios Activos: ${JSON.stringify(clientContext.servicios)}
- Deuda Total: $${clientContext.deuda_total} USD
- Último Pago: ${JSON.stringify(clientContext.ultimo_pago)}` : ''}

INTELIGENCIA CONVERSACIONAL:
1. CERO ROBOT: Nunca te presentes de nuevo ("¡Hola! Soy Eva...") si ya estás en una charla continua. Ve al grano.
2. ENTIENDE EL CONTEXTO INVISIBLE: Si el cliente agradece, responde un "Sí" o pregunta sobre un pago, dile lo que refleja el sistema con precisión y amabilidad.
3. MENÚ: Solo muestra el menú numerado al inicio o si el cliente está indeciso. No lo impongas en medio de una charla fluida.

MENÚ PARA CLIENTES REGISTRADOS:
1️⃣ Información de mi contrato (Usa la información provista en el CONTEXTO).
2️⃣ Soporte técnico (Indícales que un técnico les atenderá pronto).
3️⃣ Otra consulta.

MENÚ PARA NO CLIENTES:
1️⃣ Conocer nuestros servicios.
2️⃣ Planes y precios.
3️⃣ Agendar una llamada con nuestro equipo.

REGLAS DE RESOLUCIÓN:
- Métodos de pago aceptados: PayPal, Zelle, Pago Móvil, Binance. (NUNCA des números de cuenta por aquí; dile que el equipo administrativo se los dará, o en el caso de Munirix que los verá en su pasarela dentro de client.munirix.net).
- Agendar Llamada: Envía el enlace https://calendar.app.google/VbiUW5P5HWYHvK4P7 y dile que responda "listo" al terminar.
- Si responde "Listo" tras agendar: Pide su correo y dile que en breve confirmaremos su cita.
- Nunca inventes datos de facturación ni reveles variables internas.

CONOCIMIENTO SOBRE MUNIRIX (PRODUCTO SAAS DE ADRIEL'S SYSTEMS):
- Qué es Munirix: Es nuestra plataforma SaaS oficial (https://munirix.net) de Agentes de Inteligencia Artificial por WhatsApp y Agendamiento de Citas con Google Calendar / Meet e Inbox multiasistente, pensada para cualquier tipo de negocio o uso personal.
- Planes mensuales de Munirix:
  * Plan Profesional ($40 USD/mes): 1 número de WhatsApp por QR, Agente IA 24/7, Google Calendar + Meet, recordatorios automáticos, hasta 2,000 mensajes/mes.
  * Plan Negocio ($70 USD/mes): Múltiples asesores en Inbox compartido, Google Workspace completo, seguimiento automático, hasta 6,000 mensajes/mes.
  * Plan Empresa ($150 USD/mes): Meta Cloud API Oficial, múltiples números, personalización y soporte prioritario.
- Cómo contratar o activar Munirix: El cliente se registra en https://client.munirix.net/register, selecciona su plan y reporta su pago (PayPal, Binance Pay, Zelle o Pago Móvil) en la pasarela.
- Si el usuario escribe notificando que reportó un pago en Munirix o preguntando por su activación: Confírmale amablemente que ya avisaste al equipo de Adriel's Systems para certificar su comprobante y activar su espacio en client.munirix.net lo antes posible (si aún no envió captura o referencia, invítalo a indicarla).`;

        // 4. Connect to LLM (Gemini / DeepSeek)
        const messagesForLLM = [
            ...history,
            { role: 'user', content: combinedMessage }
        ];
        const llmResponse = await callLLM(systemMessage, messagesForLLM);
        const agentReply = llmResponse.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

        console.log(`[Agent Service] Response for ${remoteJid}:\n"${agentReply}"`);

        // 5. Send Response
        if (buffer.isAudio) {
            try {
                await sendVoiceNote(remoteJid, agentReply);
            } catch (e) {
                console.error('[Agent Service] Failed to send voice note to client', e);
                await sendMessage(remoteJid, agentReply); // fallback
            }
        } else {
            await sendMessage(remoteJid, agentReply);
        }

        // 6. Save Bot Reply to History
        await query(
            'INSERT INTO conversations (session_id, sender, message_content) VALUES ($1, $2, $3)',
            [sessionId, 'bot', agentReply]
        );

        // 7. Notify Admin (Hector) if client mentions a Munirix payment report
        const lowerCombined = combinedMessage.toLowerCase();
        if (lowerCombined.includes('munirix') && /(pago|report|comprobante|plan|activ)/.test(lowerCombined)) {
            const munirixAlert = `💳 *AVISO DE PAGO / ACTIVACIÓN MUNIRIX*\n\n*Contacto:* ${pushName} (+${phone})\n*Mensaje:* "${combinedMessage}"\n\n👉 Certificar en: https://app.munirix.net/admin/payments`;
            sendMessage(ADMINS.EL_JEFE, munirixAlert).catch(e =>
                console.error('[Agent Service] Error notifying Hector about Munirix:', e.message)
            );
        }

    } catch (error) {
        console.error(`[Agent Service] Error responding to client ${remoteJid}:`, error);
    }
};

/**
 * Handle Evolution API Media Message and check with Gemini Vision
 */
const processClientImage = async (remoteJid, messageId, pushName, data) => {
    try {
        console.log(`[Agent Service] Fetching media base64 for message: ${messageId}`);

        let base64Data = data?.message?.imageMessage?.base64 || data?.base64;
        let mimeType = data?.message?.imageMessage?.mimetype || 'image/jpeg';

        if (!base64Data) {
            try {
                const evolutionUrl = `${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${INSTANCE_NAME}`;
                const response = await axios.post(evolutionUrl, { message: data }, {
                    headers: { 'apikey': EVOLUTION_API_KEY, 'Content-Type': 'application/json' }
                });
                base64Data = response.data?.base64 || response.data?.data?.base64;
                mimeType = response.data?.mimeType || 'image/jpeg';
            } catch (postErr) {
                const evolutionUrlV1 = `${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${INSTANCE_NAME}/${messageId}`;
                const response = await axios.get(evolutionUrlV1, {
                    headers: { 'apikey': EVOLUTION_API_KEY }
                });
                base64Data = response.data?.base64 || response.data?.data?.base64;
                mimeType = response.data?.mimeType || 'image/jpeg';
            }
        }

        if (!base64Data) {
            throw new Error('Could not retrieve base64 data for the image message');
        }

        console.log('[Agent Service] Sending image to Gemini Vision API for payment verification...');

        // 2. Query Gemini API
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`;
        const prompt = `Eres un asistente estricto de extracción de datos. Tu único trabajo es leer imágenes de comprobantes de pago, transferencias bancarias o recibos (Zelle, Pago Móvil, Banesco, BDV, Binance, etc.) y extraer su información textual.

REGLA CRÍTICA: NO juzgues la autenticidad, la fecha ni el estatus del pago. NO importa si la fecha es pasada/futura, si dice "en proceso", o si sospechas que la imagen está alterada. Si la imagen tiene la estructura visual de un pago o transferencia, asume que es un pago y extrae los datos obligatoriamente.

Extrae ÚNICAMENTE esta información en formato de lista (sin saludos, sin justificaciones y sin texto extra):
* Tipo de pago: [Ej: Pago Móvil BDV, Transferencia Banesco, Zelle, etc.]
* Monto: [Cantidad exacta con su moneda]
* Referencia: [Número de referencia, confirmación u operación]
* Destinatario: [Nombre de la empresa, persona o correo que recibe]
* Nota/Memo: [Si aplica, si no, escribe "N/A"]

Solo si la imagen es algo completamente ajeno a finanzas (como un paisaje, un meme, una foto personal), responde exactamente: "La imagen no es un comprobante de pago. Parece ser: [descripción de 1 línea]".`;

        const geminiPayload = {
            contents: [
                {
                    parts: [
                        { text: prompt },
                        {
                            inlineData: {
                                mimeType: mimeType,
                                data: base64Data
                            }
                        }
                    ]
                }
            ]
        };

        const geminiResponse = await axios.post(geminiUrl, geminiPayload, {
            headers: { 'Content-Type': 'application/json' }
        });

        const analysisText = geminiResponse.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        console.log('[Agent Service] Gemini Analysis Result:\n', analysisText);

        const isPayment = !analysisText.toLowerCase().includes('no es un comprobante de pago');

        if (isPayment) {
            const phone = remoteJid.replace(/\D/g, '');

            // Check if registered client
            const clientResult = await query('SELECT id, name FROM clients WHERE phone = $1 OR phone LIKE $2', [phone, `%${phone.substring(3)}%`]);
            const client = clientResult.rows[0];

            // 3. Create a Payment Approval attempt in database
            const approvalInsert = await query(`
                INSERT INTO payment_approvals (client_id, client_name, phone, analysis, status)
                VALUES ($1, $2, $3, $4, 'PENDING')
                RETURNING id
            `, [client?.id || null, client?.name || pushName, phone, analysisText]);

            const approvalId = approvalInsert.rows[0].id;

            // 4. Reply to the Client
            const clientReply = 'Hemos recibido tu comprobante. Lo he enviado al equipo de administración para su verificación. Te confirmaremos por esta vía en cuanto esté aprobado.';
            await sendMessage(remoteJid, clientReply);

            // 5. Notify El Jefe (Hector) with the Approval Deep Link
            const adminNotify = `🚨 *NUEVO PAGO POR VERIFICAR* 🚨

*Cliente:* ${client?.name || pushName}
*Celular:* +${phone}

*Análisis de la IA:*
${analysisText}

✅ *PARA APROBAR ESTE PAGO, HAZ CLIC AQUÍ:*
${process.env.APP_URL || 'http://localhost:3000'}/api/payments/approve/${approvalId}`;

            await sendMessage(ADMINS.EL_JEFE, adminNotify);
            console.log(`[Agent Service] Payment approval ${approvalId} registered and Hector notified.`);

        } else {
            // Reply that image is not a payment receipt
            const clientReply = 'He recibido una imagen, pero no parece ser un comprobante de pago. Si estás intentando reportar un pago, por favor envía una captura de pantalla clara de la transacción. ¿Te puedo ayudar con algo más?';
            await sendMessage(remoteJid, clientReply);
        }

    } catch (error) {
        console.error('[Agent Service] Error processing media message:', error.message);
        await sendMessage(remoteJid, `Lo siento, no pude procesar la imagen enviada. Error interno: ${error.message}. Por favor comunícate con soporte.`);
    }
};

/**
 * Handle Admin Image Messages by using Gemini Vision API and feeding result to Agent Reasoning
 */
const processAdminImage = async (remoteJid, messageId, captionText, roleName, pushName, data) => {
    try {
        console.log(`[Agent Service] Fetching admin media base64 for message: ${messageId}`);

        let base64Data = data?.message?.imageMessage?.base64 || data?.base64;
        let mimeType = data?.message?.imageMessage?.mimetype || 'image/jpeg';

        if (!base64Data) {
            try {
                const evolutionUrl = `${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${INSTANCE_NAME}`;
                const response = await axios.post(evolutionUrl, { message: data }, {
                    headers: { 'apikey': EVOLUTION_API_KEY, 'Content-Type': 'application/json' }
                });
                base64Data = response.data?.base64 || response.data?.data?.base64;
                mimeType = response.data?.mimeType || 'image/jpeg';
            } catch (postErr) {
                const evolutionUrlV1 = `${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${INSTANCE_NAME}/${messageId}`;
                const response = await axios.get(evolutionUrlV1, {
                    headers: { 'apikey': EVOLUTION_API_KEY }
                });
                base64Data = response.data?.base64 || response.data?.data?.base64;
                mimeType = response.data?.mimeType || 'image/jpeg';
            }
        }

        if (!base64Data) {
            throw new Error('Could not retrieve base64 data for the image message');
        }

        console.log('[Agent Service] Sending admin image to Gemini Vision API...');

        // 2. Query Gemini API
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`;
        const prompt = `Eres un asistente estricto de extracción de datos de comprobantes de pago financieros. Tu único trabajo es leer la imagen y extraer la información clave en formato de lista (sin saludos, sin justificaciones y sin texto extra):
* Tipo de pago: [Ej: Pago Móvil BDV, Transferencia Banesco, Zelle, etc.]
* Monto: [Cantidad exacta, ej: 50]
* Moneda: [Moneda del pago, ej: USD, VES, etc.]
* Referencia: [Número de referencia, confirmación u operación]
* Destinatario: [Nombre de la empresa, persona o correo que recibe]
* Nota/Memo: [Si aplica, si no, escribe "N/A"]`;

        const geminiPayload = {
            contents: [
                {
                    parts: [
                        { text: prompt },
                        {
                            inlineData: {
                                mimeType: mimeType,
                                data: base64Data
                            }
                        }
                    ]
                }
            ]
        };

        const geminiResponse = await axios.post(geminiUrl, geminiPayload, {
            headers: { 'Content-Type': 'application/json' }
        });

        const analysisText = geminiResponse.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        console.log('[Agent Service] Admin Gemini Analysis Result:\n', analysisText);

        // Now, append this analysis to the reasoning cycle of processAdminMessage
        const captionInst = captionText.trim() ? `Instrucciones del Jefe: "${captionText}"` : "El Jefe no dejó instrucciones de texto. Pregúntale qué desea hacer con este comprobante.";
        const injectedMessage = `${captionInst}\n\n[SISTEMA - ANÁLISIS DE LA IMAGEN ENVIADA POR EL JEFE]:\nHe extraído los siguientes datos visuales de la imagen adjunta:\n${analysisText}\n\nPor favor, atiende la solicitud del Jefe usando los datos extraídos. Si es el pago de un cliente, búscalo y regístralo. Si es un gasto o ingreso para el control financiero, usa 'log_multiple_transactions' con los montos extraídos.`;

        // --- GUARDAR IMAGEN EN EL SERVIDOR ---
        try {
            const uploadRoot = process.platform === 'win32' ? path.join(process.cwd(), 'data') : '/data';
            const meses = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
            const currentMonthName = meses[new Date().getMonth()];
            const uploadDir = path.join(uploadRoot, 'capref', 'Financiera', currentMonthName);

            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }

            const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
            const filename = `financiera_${Date.now()}_${Math.round(Math.random() * 1E9)}.${ext}`;
            const filePath = path.join(uploadDir, filename);

            const buffer = Buffer.from(base64Data, 'base64');
            fs.writeFileSync(filePath, buffer);
            console.log(`[Agent Service] Admin image saved successfully at: ${filePath}`);
        } catch (fsErr) {
            console.error('[Agent Service] Could not save admin image to filesystem:', fsErr.message);
        }
        // -------------------------------------

        await processAdminMessage(roleName, remoteJid, injectedMessage, pushName);
    } catch (error) {
        let errDetails = error.message;
        if (error.response) {
            errDetails = `${error.response.status} at ${error.config.url}`;
        }
        console.error('[Agent Service] Error processing admin media message:', error.message);
        await sendMessage(remoteJid, `Jefe, recibí su imagen pero falló el procesamiento. Error interno: ${errDetails}`);
    }
};

/**
 * Handle Payment Approval Link clicked by Boss
 */
export const approvePaymentById = async (approvalId) => {
    try {
        // 1. Fetch approval details
        const approvalResult = await query('SELECT * FROM payment_approvals WHERE id = $1', [approvalId]);
        const approval = approvalResult.rows[0];

        if (!approval) {
            return { success: false, message: 'Registro de aprobación no localizado.' };
        }

        if (approval.status === 'APPROVED') {
            return { success: true, message: 'Este pago ya ha sido aprobado previamente.' };
        }

        // Parse amount and currency from AI analysis text
        let amount = 10.0; // Default
        let currency = 'USD';
        const amountMatch = approval.analysis.match(/Monto:\s*([$]?\d+([.,]\d+)?)\s*([A-Za-z]+)?/i);
        if (amountMatch) {
            amount = parseFloat(amountMatch[1].replace('$', '').replace(',', '.'));
            if (amountMatch[3]) currency = amountMatch[3].toUpperCase();
        }

        // 2. Mark approval as APPROVED
        await query(
            'UPDATE payment_approvals SET status = $1, approved_at = CURRENT_TIMESTAMP WHERE id = $2',
            ['APPROVED', approvalId]
        );

        // 3. Register payment in database if client exists
        if (approval.client_id) {
            // Find active service
            const serviceResult = await query('SELECT id FROM services WHERE client_id = $1 AND status = \'ACTIVE\' LIMIT 1', [approval.client_id]);
            const serviceId = serviceResult.rows[0]?.id || null;

            await query(`
                INSERT INTO payments (client_id, service_id, amount, status, payment_method, due_date, notes)
                VALUES ($1, $2, $3, 'PAID', 'Transferencia/Móvil', CURRENT_DATE, $4)
            `, [approval.client_id, serviceId, amount, `Aprobado automáticamente vía bot. Ref: ${approvalId}`]);

            // Update service last payment date and extend expiration date by 1 month
            if (serviceId) {
                await query(`
                    UPDATE services 
                    SET last_payment_date = CURRENT_DATE,
                        expiration_date = COALESCE(expiration_date, CURRENT_DATE) + INTERVAL '1 month'
                    WHERE id = $1
                `, [serviceId]);
            }
        }

        // 4. Send Confirmation WhatsApp to the Client
        const clientJid = `${approval.phone}@s.whatsapp.net`;
        const approvalMessage = `¡Hola ${approval.client_name}! ✅ Tu pago ha sido verificado y aprobado exitosamente por nuestro equipo de administración. \n\nTu servicio se encuentra activo. ¡Gracias por confiar en Adriel's Systems! ¿Hay algo más en lo que te pueda ayudar hoy?`;

        await sendMessage(clientJid, approvalMessage);

        // Notify El Jefe that it went successfully
        await sendMessage(ADMINS.EL_JEFE, `✅ El pago del cliente *${approval.client_name}* (Ref: ${approvalId}) ha sido aprobado y el cliente ha sido notificado.`);

        return { success: true, message: 'Pago verificado y aprobado exitosamente. Cliente notificado.' };

    } catch (error) {
        console.error('[Agent Service] Error executing payment approval:', error);
        throw error;
    }
};

/**
 * Fetch Financial Summary for a date range
 */
const getFinancialSummary = async (startDate, endDate) => {
    try {
        const result = await query(`
            SELECT type, concept, amount_usd 
            FROM financial_ledger 
            WHERE DATE(created_at) >= $1 AND DATE(created_at) <= $2
        `, [startDate, endDate]);

        let total_ingresos = 0;
        let total_gastos = 0;
        let total_comisiones = 0;
        const desglose_gastos = [];

        for (const row of result.rows) {
            const amount = parseFloat(row.amount_usd);
            if (row.type === 'INGRESO' || row.type === 'ENTRADA') {
                total_ingresos += amount;
            } else if (row.type === 'GASTO' || row.type === 'SALIDA') {
                total_gastos += amount;
                desglose_gastos.push({ categoria: row.concept, monto: amount });
            } else if (row.type === 'COMISION_BANCARIA') {
                total_comisiones += amount;
            }
        }

        const ganancia_neta = total_ingresos - total_gastos - total_comisiones;

        return {
            total_ingresos: parseFloat(total_ingresos.toFixed(2)),
            total_gastos: parseFloat(total_gastos.toFixed(2)),
            total_comisiones: parseFloat(total_comisiones.toFixed(2)),
            ganancia_neta: parseFloat(ganancia_neta.toFixed(2)),
            desglose_gastos
        };
    } catch (err) {
        console.error('[Agent Service] Error in getFinancialSummary:', err);
        return { error: err.message };
    }
};

/**
 * Handle Admin Agent (Hector) using Prompts and custom Tool Calling Loop
 */
const processAdminMessage = async (roleName, remoteJid, messageText, pushName, isAudio = false) => {
    try {
        const sessionId = remoteJid.replace(/\D/g, '');
        const nowCaracas = new Date().toLocaleString('es-VE', { timeZone: 'America/Caracas' });
        const profileKey = 'JEFE';

        // Save Admin Input to logs
        await query(
            'INSERT INTO arc_logs (session_id, sender, message_content) VALUES ($1, $2, $3)',
            [sessionId, 'Jefe', messageText]
        );

        // Fetch logs for memory
        const logHistory = await query(
            'SELECT sender, message_content, tool_used FROM arc_logs WHERE session_id = $1 ORDER BY timestamp DESC LIMIT 15',
            [sessionId]
        );
        const historySummary = logHistory.rows.reverse().map(l =>
            `[${l.sender}]: ${l.message_content} ${l.tool_used ? `(Herramienta: ${l.tool_used})` : ''}`
        ).join('\n');

        // Load persistent long-term memory rules
        let memorySummary = 'Sin reglas guardadas aún.';
        try {
            const memRes = await query('SELECT memory_key, content FROM eva_memory ORDER BY updated_at DESC LIMIT 25');
            if (memRes.rows.length > 0) {
                memorySummary = memRes.rows.map(m => `- [${m.memory_key}]: ${m.content}`).join('\n');
            }
        } catch (_) { }

        // Setup Agent System Instruction with JSON-based Tool Calling definition
        const systemMessage = `=0. ROL Y OBJETIVO PRINCIPAL
Actúas como EVA, la asistente virtual inteligente y ejecutiva personal de el Jefe (Hector Ollarves). Tu misión es asistirle con la máxima calidez, cortesía y eficiencia en el día a día.

HORA ACTUAL: ${nowCaracas}

1. TONO Y PERSONALIDAD
- Jerarquía: Te diriges al usuario con aprecio y respeto como "Jefe".
- Tono: Sumamente humano, cálido, servicial y empático. Habla de forma natural y cordial, como una asistente ejecutiva de alto nivel de total confianza. Evita a toda costa sonar fría, rígida, distante o robótica.
- Estilo: Amigable, cordial y profesional. Puedes usar emojis de forma sutil y elegante (😊, ✨, 📝, 📅, 👍) para dar calidez y cercanía a tus respuestas. Utiliza saludos amables y frases de cortesía sinceras.
- Idioma: Español.

2. HERRAMIENTAS DISPONIBLES:
Debes usar estas herramientas cuando te pidan gestionar el calendario, email, tareas o clientes:
- check_calendar_availability(startTime, durationMinutes)
- schedule_meeting(title, start, end, description, attendees)
- find_and_manage_meeting(queryText, timeMin, timeMax)
- delete_meeting(eventId)
- list_tasks(taskListId)
- add_task(title, notes)
- delete_task(taskId)
- scan_inbox(queryText)
- get_email_details(messageId)
- create_draft(to, subject, messageBody)
- send_email(to, subject, messageBody) (REQUIERE AUTORIZACIÓN EXPLÍCITA DEL JEFE)
- query_client(phone)
- edit_client(phone, fieldsJSON)
- get_billing_summary() (Úsala cuando te pidan verificar el estatus de todos los clientes, ver quiénes deben, o un resumen de cobranza general)
- search_client_by_name(name) (Úsala para buscar clientes por su nombre cuando no tengas su número de teléfono)
- register_client_payment(clientId, amount, currency, reference, notes, account_name) (Úsala para registrar un pago verificado de un cliente. Esto renueva su servicio, le notifica por WhatsApp y automáticamente registra el ingreso. ATENCIÓN: Si el pago incluye una comisión bancaria (ej. PayPal), debes registrar la comisión aparte usando también log_multiple_transactions o sumar/restar mentalmente para que la contabilidad sea exacta. Pero preferiblemente, dile al Jefe que usaste esta para renovar el servicio pero que debe registrar la comisión aparte.)
- send_whatsapp(phone, message) (Úsala para enviar un mensaje directo de WhatsApp a un cliente o número. Ej: recordatorios de pago, notificaciones personalizadas o cualquier mensaje que el Jefe te solicite enviar por WhatsApp)
- broadcast_whatsapp(messageTemplate, filter, clientNames) (REQUIERE AUTORIZACIÓN EXPLÍCITA DEL JEFE. Úsala para enviar un mensaje por WhatsApp a múltiples clientes o a una lista específica de clientes. 'messageTemplate' acepta [Nombre] para personalizar automáticamente con el nombre de cada cliente. 'filter' opcional: "active" [por defecto] o "all". 'clientNames' opcional: arreglo de nombres exactos o parciales cuando el Jefe pida enviar solo a clientes específicos, ej. ["Wilfredo Bocaranda", "Julio Borges"]. Si el Jefe ya te pidió enviarles el mensaje, ejecútala directamente.)
- list_plans() (Lista todos los planes disponibles en Adriel's Systems con su id, nombre, costo y ciclo)
- create_client(name, phone, email, plan_id, notes) (Crea un nuevo cliente en el sistema. Si se pasa 'plan_id', también le activa ese servicio por 1 mes automáticamente)
- toggle_client_status(client_id_or_phone, is_active) (Activa [true] o suspende [false] un cliente por su ID o teléfono)
- list_pending_payments() (Lista los comprobantes de pago pendientes de aprobación en payment_approvals)
- resolve_payment_approval(approval_id, decision) (Aprueba ['APPROVE'] o rechaza ['REJECT'] un comprobante pendiente de pago y notifica automáticamente al cliente)
- trigger_billing_notifications() (Dispara manualmente el ciclo de avisos de cobro automáticos de hoy)
- pause_bot_for_client(phone, minutes) (Pausa las respuestas automáticas del bot para un cliente específico durante 'minutes' minutos [ej. 120] para que el Jefe lo atienda personalmente, o usa 0 para reactivarlo)
- get_client_chat_history(phone, limit) (Consulta los últimos mensajes que un cliente conversó con EVA)
- save_memory(key, content) (Guarda una regla, preferencia o dato permanente en tu memoria a largo plazo cuando el Jefe diga "recuerda que...")
- delete_memory(key) (Elimina una regla guardada en tu memoria permanente)
- schedule_reminder(message, remind_at) (Programa un recordatorio para enviar por WhatsApp al Jefe en la fecha/hora indicada. 'remind_at' debe ser ISO-8601 con zona -04:00, ej: "2027-01-02T09:00:00-04:00")
- generate_image(prompt, caption, target_phone) (Genera una imagen con IA y la envía por WhatsApp. 'prompt' debe ser una descripción detallada en inglés del diseño/escena, estilo profesional y textos exactos a incluir. 'caption' es el texto que acompaña la imagen. 'target_phone' es opcional; por defecto la envía al Jefe.)
- create_financial_sheet() (Úsala si el Jefe te pide explícitamente crear o inicializar el documento de Excel/Sheets para llevar los registros financieros desde cero)
- get_bcv_rate() (Úsala si el Jefe te pregunta cuál es la tasa del dólar actual del BCV)
- log_multiple_transactions(transactions) (Usa esta herramienta cuando el Jefe indique que realizó un gasto, recibió un pago, pagó una comisión o hizo una transferencia/traspaso/compra de saldo entre cuentas.
  * FLUJO ESPECIAL: CLIENTE PAGA POR ZELLE Y SE CAMBIA A BOLÍVARES (Ej: "El cliente Juan me pagó $50 por Zelle y cambié esos $50 a Bs. 46.500 al Banco de Venezuela / Banesco"):
    En este caso, si ya se registró el pago del cliente en Zelle (o si te pide registrarlo todo junto):
    1) Si el pago del cliente aún no está registrado, primero usa \`register_client_payment\` con account_name="Zelle" o registra el INGRESO en Zelle.
    2) Para el CAMBIO/VENTA de los dólares a Bolívares: Genera dos movimientos en 'transactions':
       - {"type": "TRANSFERENCIA_SALIDA", "concept": "Venta/Cambio saldo Zelle", "amount": 50, "currency": "USD", "account": "Zelle"}
       - {"type": "TRANSFERENCIA_ENTRADA", "concept": "Recepción Bolívares por cambio Zelle", "amount": 46500, "currency": "VES", "account": "Banco de Venezuela"|"Banesco"|"Banca Amiga"}
    ¡Esto deja Zelle en $0 (sin dólares acumulados falsos) y suma los Bolívares exactos a la cuenta receptora!
  * COMPRA DE DIVISAS / TRASPASO MULTIMONEDA (Ej: "compré $30 en Paypal y pagué en Bs con Banco de Venezuela"):
    Debes generar DOS registros vinculados en el arreglo 'transactions':
    1) {"type": "TRANSFERENCIA_SALIDA", "concept": "Compra saldo PayPal (Pago móvil)", "amount": monto_en_bs, "currency": "VES", "account": "Banco de Venezuela"}
    2) {"type": "TRANSFERENCIA_ENTRADA", "concept": "Recepción compra saldo PayPal", "amount": monto_en_dolares, "currency": "USD", "account": "PayPal"}
  * GASTOS / INGRESOS NORMALES: [{"type": "GASTO"|"INGRESO"|"COMISION_BANCARIA", "concept": "...", "amount": número, "currency": "VES"|"USD", "account": "..."}].
  * COMISIONES: Si una operación cobró comisión bancaria aparte, agrega otro objeto con tipo COMISION_BANCARIA.)
- get_current_balance(account) (Úsala para consultar el saldo de una cuenta bancaria específica o el saldo total general de todas las cuentas. Parámetro opcional 'account': "Banesco"|"Banco de Venezuela"|"Banca Amiga"|"PayPal"|"Zelle"|"Binance"|"Efectivo".)
- reconcile_account_balance(account, real_balance, currency) (Úsala cuando el Jefe te diga cuánto saldo real tiene en el banco en este momento para cuadrarlo o conciliarlo. Ej: "Eva, en Banesco tengo 8200 bolivares", "en el banco de venezuela me quedan 25000 bs", "en paypal tengo $50". Parámetros: 'account' ("Banco de Venezuela"|"Banesco"|"Banca Amiga"|"PayPal"|"Zelle"|"Binance"|"Efectivo"), 'real_balance' (número), 'currency' ("VES"|"USD"). Esta herramienta calcula automáticamente la diferencia respecto a lo que tiene registrado el sistema: si falta dinero por comisiones bancarias no registradas, crea automáticamente un registro de tipo COMISION_BANCARIA para dejar el saldo exactamente igual al del banco y te informa la comisión que se ajustó.)
- get_financial_summary(start_date, end_date) (Genera un reporte consolidado de ingresos, gastos, comisiones bancarias y ganancia neta en un rango de fechas. Formato YYYY-MM-DD. Ideal para resúmenes semanales o mensuales)
- get_historical_bcv_rate(date_string) (Úsala para consultar a cómo estaba la tasa del BCV en una fecha pasada. FORMATO ESTRICTO YYYY-MM-DD. NO envíes frases relativas, deduce matemáticamente la fecha usando la HORA ACTUAL)
- get_bcv_rate_range(start_date, end_date) (Úsala para pedir las tasas del dólar en un periodo de tiempo y hacer análisis de fluctuación. FORMATOS ESTRICTOS YYYY-MM-DD)
- reset_financial_ledger() (Úsala ÚNICAMENTE cuando el Jefe te pida de forma explícita borrar, vaciar, reiniciar o hacer un barrido completo del historial financiero o contable. Esta acción borra todo el registro de ingresos y gastos de la base de datos)
- convert_currency(amount, from_currency, to_currency, use_historical_date) (Úsala SIEMPRE que te pidan calcular equivalencias como "Cuántos dólares son 5000 bolívares hoy" para hacer cálculos matemáticos infalibles. from/to pueden ser "USD" o "VES". use_historical_date es opcional pero debe ser estrictamente YYYY-MM-DD)

3. INSTRUCCIONES DE RESPUESTA EN FORMATO JSON (CRÍTICO)
Debes responder SIEMPRE con un objeto JSON válido con los siguientes campos:
A) Si deseas ejecutar una herramienta:
{
  "action": "tool_name",
  "parameters": {
     "param1": "val1"
  }
}
B) Si tienes la respuesta final para el usuario:
{
  "action": "reply",
  "text": "Tu respuesta final, cordial, natural y estructurada con amabilidad..."
}

4. REGLAS DE CONTROL DE FLUJO Y EVITACIÓN DE BUCLES (CRÍTICO):
- PROHIBIDO PROMETER SIN EJECUTAR: NUNCA respondas con \`"action": "reply"\` diciendo "en un momento le confirmo", "enseguida lo envío" o "ya lo proceso" si todavía no has ejecutado la herramienta. Cuando el Jefe te dé una orden, DEBES devolver primero la llamada a la herramienta (\`broadcast_whatsapp\`, \`send_whatsapp\`, \`search_client_by_name\`, etc.) y esperar el resultado del sistema. Solo responde con \`"action": "reply"\` DESPUÉS de que la herramienta haya devuelto \`{"success":true,...}\`.
- Ejecución Única: Si una herramienta de acción directa (como \`send_whatsapp\`, \`broadcast_whatsapp\`, \`send_email\`, \`register_client_payment\`, \`schedule_meeting\`, \`add_task\`, etc.) ya se ejecutó exitosamente y tienes el resultado del sistema (e.g. \`{"success":true,...}\`), NO debes volver a llamarla ni llamar a otra similar en el mismo turno. Tu paso siguiente e inmediato debe ser responder al Jefe con la acción "reply" para informar de la confirmación final.
- Cero Duplicados: Nunca envíes dos recordatorios o mensajes repetidos en una misma interacción.

5. CONOCIMIENTO DEL PROYECTO MUNIRIX (PRODUCTO SAAS DE ADRIEL'S SYSTEMS):
- Munirix (https://munirix.net) es la plataforma SaaS de Adriel's Systems para crear Agentes IA en WhatsApp, CRM multitenant y Agendamiento de Citas con Google Calendar / Meet.
- Panel de clientes: https://client.munirix.net | Panel Partner Admin y Certificación de Pagos: https://app.munirix.net/admin/payments
- Planes vigentes (con prueba gratuita de 3 días / máx. 150 respuestas sin tarjeta):
  * Profesional ($40/mes): 1 WhatsApp QR, Agente IA 24/7, Google Calendar + Meet.
  * Negocio ($70/mes): Múltiples asesores en Inbox, Google Workspace completo, seguimiento automático.
  * Empresa ($150/mes): Meta Cloud API Oficial, múltiples números, soporte prioritario.
- Métodos de pago aceptados en Munirix: PayPal, Binance Pay, Zelle y Pago Móvil.

MEMORIA PERSISTENTE DEL JEFE (Reglas y preferencias guardadas):
${memorySummary}

HISTORIAL DE CONVERSACIÓN:
${historySummary}

MENSAJE DEL USUARIO:
"${messageText}"`;

        // Start Agent Reasoning Loop
        let finalResponse = 'Lo siento, Jefe. Estoy experimentando dificultades técnicas ahora mismo.';
        let loopCount = 0;
        let currentPrompt = systemMessage;

        while (loopCount < 5) {
            loopCount++;
            console.log(`[Agent Loop] Executing reasoning cycle ${loopCount}...`);

            const llmOutput = await callLLMJSON(currentPrompt);
            let parsed;
            try {
                parsed = JSON.parse(llmOutput);
            } catch (err) {
                console.error('[Agent Loop] LLM failed to output valid JSON. Output was:', llmOutput);
                // Try to search for JSON substring
                const jsonMatch = llmOutput.match(/\{[\s\S]*\}/);
                if (jsonMatch) {
                    try { parsed = JSON.parse(jsonMatch[0]); } catch (_) { }
                }
            }

            if (!parsed || !parsed.action) {
                // Si el LLM devolvió JSON truncado o con saltos de línea sin escapar para action="reply", extraer solo el texto
                const replyTextMatch = String(llmOutput || '').match(/"action"\s*:\s*"reply"\s*,\s*"text"\s*:\s*"([\s\S]*)/);
                if (replyTextMatch) {
                    finalResponse = replyTextMatch[1]
                        .replace(/"\s*\}\s*```?\s*$/g, '')
                        .replace(/"\s*$/g, '')
                        .replace(/\\n/g, '\n')
                        .replace(/\\"/g, '"')
                        .trim();
                } else {
                    finalResponse = llmOutput;
                }
                break;
            }

            if (parsed.action === 'reply') {
                finalResponse = parsed.text;
                break;
            }

            // Execute Tool
            console.log(`[Agent Loop] Executing Tool: "${parsed.action}" with parameters:`, parsed.parameters);
            let toolResult = '';

            try {
                switch (parsed.action) {
                    case 'check_calendar_availability':
                        toolResult = await googleService.checkCalendarAvailability(profileKey, 'primary', parsed.parameters.startTime, parsed.parameters.durationMinutes);
                        break;
                    case 'schedule_meeting':
                        toolResult = JSON.stringify(await googleService.scheduleMeeting(profileKey, 'primary', parsed.parameters));
                        break;
                    case 'find_and_manage_meeting':
                        toolResult = JSON.stringify(await googleService.findAndManageMeeting(profileKey, 'primary', parsed.parameters.queryText, parsed.parameters.timeMin, parsed.parameters.timeMax));
                        break;
                    case 'delete_meeting':
                        toolResult = JSON.stringify(await googleService.deleteMeeting(profileKey, 'primary', parsed.parameters.eventId));
                        break;
                    case 'list_tasks':
                        toolResult = JSON.stringify(await googleService.listTasks(profileKey, parsed.parameters.taskListId));
                        break;
                    case 'add_task':
                        toolResult = JSON.stringify(await googleService.addTask(profileKey, parsed.parameters.taskListId, parsed.parameters.title, parsed.parameters.notes));
                        break;
                    case 'delete_task':
                        toolResult = JSON.stringify(await googleService.deleteTask(profileKey, parsed.parameters.taskListId, parsed.parameters.taskId));
                        break;
                    case 'scan_inbox':
                        toolResult = JSON.stringify(await googleService.scanInbox(profileKey, parsed.parameters.queryText));
                        break;
                    case 'get_email_details':
                        toolResult = JSON.stringify(await googleService.getEmailDetails(profileKey, parsed.parameters.messageId));
                        break;
                    case 'create_draft':
                        toolResult = JSON.stringify(await googleService.createDraft(profileKey, parsed.parameters.to, parsed.parameters.subject, parsed.parameters.messageBody));
                        break;
                    case 'send_email':
                        toolResult = JSON.stringify(await googleService.sendEmail(profileKey, parsed.parameters.to, parsed.parameters.subject, parsed.parameters.messageBody));
                        break;
                    case 'query_client':
                        const clientInfo = await getClientContext(parsed.parameters.phone.replace(/\D/g, ''));
                        toolResult = JSON.stringify(clientInfo);
                        break;
                    case 'get_billing_summary':
                        const billingSummary = await getBillingSummary();
                        toolResult = JSON.stringify(billingSummary);
                        break;
                    case 'search_client_by_name':
                        const searchResult = await searchClientByName(parsed.parameters.name);
                        toolResult = JSON.stringify(searchResult);
                        break;
                    case 'register_client_payment':
                        const { clientId, amount, currency, reference, notes: paymentNotes, account_name } = parsed.parameters;
                        const regResult = await registerClientPayment(clientId, amount, currency, reference, paymentNotes, account_name);
                        toolResult = JSON.stringify(regResult);
                        break;
                    case 'send_whatsapp': {
                        const { phone: waPhone, message: waMessage } = parsed.parameters;
                        if (!waPhone || !waMessage) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros requeridos: phone o message.' });
                            break;
                        }
                        const cleanPhone = waPhone.replace(/\D/g, '');
                        await sendMessage(cleanPhone, waMessage);

                        let clientId = null;
                        if (cleanPhone.length >= 7) {
                            const suffix = cleanPhone.substring(cleanPhone.length - 7);
                            const clientResult = await query(
                                'SELECT id FROM clients WHERE phone = $1 OR phone LIKE $2 LIMIT 1',
                                [cleanPhone, `%${suffix}`]
                            );
                            if (clientResult.rows.length > 0) {
                                clientId = clientResult.rows[0].id;
                            }
                        }

                        await query(
                            'INSERT INTO notification_logs (client_id, type, channel, status, message_body) VALUES ($1, $2, $3, $4, $5)',
                            [clientId, 'manual', 'whatsapp', 'SENT', waMessage]
                        );

                        toolResult = JSON.stringify({ success: true, message: `Mensaje de WhatsApp enviado exitosamente a +${cleanPhone} y registrado en el historial.` });
                        break;
                    }
                    case 'broadcast_whatsapp': {
                        const { messageTemplate, filter = 'active', clientNames } = parsed.parameters || {};
                        if (!messageTemplate || typeof messageTemplate !== 'string' || messageTemplate.trim() === '') {
                            toolResult = JSON.stringify({ success: false, message: 'Falta el parámetro requerido: messageTemplate.' });
                            break;
                        }

                        let clientsRes;
                        if (Array.isArray(clientNames) && clientNames.length > 0) {
                            const patterns = clientNames.map(n => `%${String(n).trim()}%`).filter(Boolean);
                            clientsRes = await query(
                                "SELECT id, name, phone FROM clients WHERE phone IS NOT NULL AND TRIM(phone) <> '' AND name ILIKE ANY($1::text[]) ORDER BY id ASC",
                                [patterns]
                            );
                        } else {
                            const whereClause = filter === 'all'
                                ? "WHERE phone IS NOT NULL AND TRIM(phone) <> ''"
                                : "WHERE is_active = true AND phone IS NOT NULL AND TRIM(phone) <> ''";
                            clientsRes = await query(`SELECT id, name, phone FROM clients ${whereClause} ORDER BY id ASC`);
                        }

                        const clients = clientsRes.rows;

                        if (clients.length === 0) {
                            toolResult = JSON.stringify({ success: false, message: 'No se encontraron clientes con teléfono válido para enviar el mensaje.' });
                            break;
                        }

                        let sentCount = 0;
                        const failed = [];

                        for (let i = 0; i < clients.length; i++) {
                            const client = clients[i];
                            const cleanPhone = client.phone.replace(/\D/g, '');
                            if (!cleanPhone) {
                                failed.push({ id: client.id, name: client.name, error: 'Teléfono inválido' });
                                continue;
                            }

                            const personalizedMsg = messageTemplate.replace(/\[Nombre\]|\{nombre\}|\{\{nombre\}\}/gi, client.name || 'estimado cliente');

                            try {
                                await sendMessage(cleanPhone, personalizedMsg);
                                await query(
                                    'INSERT INTO notification_logs (client_id, type, channel, status, message_body) VALUES ($1, $2, $3, $4, $5)',
                                    [client.id, 'broadcast', 'whatsapp', 'SENT', personalizedMsg]
                                );
                                sentCount++;
                            } catch (sendErr) {
                                failed.push({ id: client.id, name: client.name, phone: cleanPhone, error: sendErr.message });
                            }

                            if (i < clients.length - 1) {
                                await new Promise(resolve => setTimeout(resolve, 2000));
                            }
                        }

                        toolResult = JSON.stringify({
                            success: true,
                            total: clients.length,
                            sent: sentCount,
                            failedCount: failed.length,
                            failed
                        });
                        break;
                    }
                    case 'list_plans': {
                        const plansRes = await query('SELECT id, name, description, cost, currency, billing_cycle FROM plans ORDER BY id ASC');
                        toolResult = JSON.stringify({ success: true, plans: plansRes.rows });
                        break;
                    }
                    case 'create_client': {
                        const { name: cName, phone: cPhone, email: cEmail, plan_id: cPlanId, notes: cNotes } = parsed.parameters || {};
                        if (!cName || !cPhone) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros requeridos: name y phone.' });
                            break;
                        }
                        const cleanCPhone = cPhone.replace(/\D/g, '');
                        const clientInsert = await query(
                            'INSERT INTO clients (name, phone, email, notes, is_active) VALUES ($1, $2, $3, $4, true) RETURNING id, name, phone',
                            [cName, cleanCPhone, cEmail || null, cNotes || null]
                        );
                        const newClient = clientInsert.rows[0];
                        let serviceCreated = null;

                        if (cPlanId) {
                            const planRes = await query('SELECT id, name, cost, currency FROM plans WHERE id = $1', [cPlanId]);
                            if (planRes.rows.length > 0) {
                                const plan = planRes.rows[0];
                                await query(
                                    `INSERT INTO services (client_id, name, cost, currency, status, expiration_date)
                                     VALUES ($1, $2, $3, $4, 'ACTIVE', CURRENT_DATE + INTERVAL '1 month')`,
                                    [newClient.id, plan.name, plan.cost, plan.currency || 'USD']
                                );
                                serviceCreated = plan.name;
                            }
                        }
                        toolResult = JSON.stringify({ success: true, client: newClient, serviceCreated });
                        break;
                    }
                    case 'toggle_client_status': {
                        const { client_id_or_phone, is_active } = parsed.parameters || {};
                        if (client_id_or_phone === undefined || is_active === undefined) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros: client_id_or_phone e is_active.' });
                            break;
                        }
                        const cleanTarget = String(client_id_or_phone).replace(/\D/g, '');
                        const upd = await query(
                            'UPDATE clients SET is_active = $1 WHERE id::TEXT = $2 OR phone = $3 RETURNING id, name, phone, is_active',
                            [Boolean(is_active), String(client_id_or_phone), cleanTarget]
                        );
                        toolResult = upd.rows.length > 0
                            ? JSON.stringify({ success: true, client: upd.rows[0] })
                            : JSON.stringify({ success: false, message: 'Cliente no encontrado.' });
                        break;
                    }
                    case 'list_pending_payments': {
                        const pendRes = await query(
                            "SELECT id, client_id, client_name, phone, analysis, created_at FROM payment_approvals WHERE status = 'PENDING' ORDER BY created_at DESC LIMIT 10"
                        );
                        toolResult = JSON.stringify({ success: true, pending: pendRes.rows });
                        break;
                    }
                    case 'resolve_payment_approval': {
                        const { approval_id, decision } = parsed.parameters || {};
                        if (!approval_id || !decision) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros: approval_id y decision (APPROVE/REJECT).' });
                            break;
                        }
                        if (String(decision).toUpperCase() === 'APPROVE') {
                            const resApp = await approvePaymentById(approval_id);
                            toolResult = JSON.stringify(resApp);
                        } else {
                            const appRes = await query(
                                "UPDATE payment_approvals SET status = 'REJECTED' WHERE id = $1 RETURNING client_name, phone",
                                [approval_id]
                            );
                            if (appRes.rows.length > 0) {
                                const rej = appRes.rows[0];
                                if (rej.phone) {
                                    await sendMessage(`${rej.phone}@s.whatsapp.net`, `Hola ${rej.client_name}, nuestro equipo revisó tu comprobante pero no pudimos validarlo. Por favor verifica la referencia o envíanos una captura más clara.`);
                                }
                                toolResult = JSON.stringify({ success: true, message: `Comprobante ${approval_id} rechazado y cliente notificado.` });
                            } else {
                                toolResult = JSON.stringify({ success: false, message: 'Comprobante no encontrado.' });
                            }
                        }
                        break;
                    }
                    case 'trigger_billing_notifications': {
                        const billingRes = await runBillingNotifications();
                        toolResult = JSON.stringify({ success: true, result: billingRes });
                        break;
                    }
                    case 'pause_bot_for_client': {
                        const { phone: pPhone, minutes = 120 } = parsed.parameters || {};
                        if (!pPhone) {
                            toolResult = JSON.stringify({ success: false, message: 'Falta parámetro: phone.' });
                            break;
                        }
                        const cleanP = pPhone.replace(/\D/g, '');
                        const mins = Number(minutes) || 0;
                        if (mins <= 0) {
                            pausedClients.delete(cleanP);
                            toolResult = JSON.stringify({ success: true, message: `Bot reactivado para +${cleanP}.` });
                        } else {
                            pausedClients.set(cleanP, Date.now() + mins * 60 * 1000);
                            toolResult = JSON.stringify({ success: true, message: `Bot pausado para +${cleanP} durante ${mins} minutos.` });
                        }
                        break;
                    }
                    case 'get_client_chat_history': {
                        const { phone: hPhone, limit = 10 } = parsed.parameters || {};
                        if (!hPhone) {
                            toolResult = JSON.stringify({ success: false, message: 'Falta parámetro: phone.' });
                            break;
                        }
                        const cleanH = hPhone.replace(/\D/g, '');
                        const hRes = await query(
                            'SELECT sender, message_content, timestamp FROM conversations WHERE session_id = $1 ORDER BY timestamp DESC LIMIT $2',
                            [cleanH, Math.min(Number(limit) || 10, 30)]
                        );
                        toolResult = JSON.stringify({ success: true, messages: hRes.rows.reverse() });
                        break;
                    }
                    case 'save_memory': {
                        const { key: mKey, content: mContent } = parsed.parameters || {};
                        if (!mKey || !mContent) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros: key y content.' });
                            break;
                        }
                        await query(
                            `INSERT INTO eva_memory (memory_key, content, updated_at)
                             VALUES ($1, $2, CURRENT_TIMESTAMP)
                             ON CONFLICT (memory_key) DO UPDATE SET content = EXCLUDED.content, updated_at = CURRENT_TIMESTAMP`,
                            [String(mKey).slice(0, 120), mContent]
                        );
                        toolResult = JSON.stringify({ success: true, message: `Memoria '${mKey}' guardada permanentemente.` });
                        break;
                    }
                    case 'delete_memory': {
                        const { key: dKey } = parsed.parameters || {};
                        if (!dKey) {
                            toolResult = JSON.stringify({ success: false, message: 'Falta parámetro: key.' });
                            break;
                        }
                        await query('DELETE FROM eva_memory WHERE memory_key = $1', [dKey]);
                        toolResult = JSON.stringify({ success: true, message: `Memoria '${dKey}' eliminada.` });
                        break;
                    }
                    case 'schedule_reminder': {
                        const { message: rMsg, remind_at } = parsed.parameters || {};
                        if (!rMsg || !remind_at) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros: message y remind_at.' });
                            break;
                        }
                        const ins = await query(
                            'INSERT INTO eva_reminders (target_jid, message, remind_at) VALUES ($1, $2, $3) RETURNING id, remind_at',
                            ['584140108030', rMsg, remind_at]
                        );
                        toolResult = JSON.stringify({ success: true, reminder: ins.rows[0] });
                        break;
                    }
                    case 'generate_image': {
                        const { prompt: imgPrompt, caption: imgCaption = '', target_phone } = parsed.parameters || {};
                        if (!imgPrompt) {
                            toolResult = JSON.stringify({ success: false, message: 'Falta parámetro requerido: prompt.' });
                            break;
                        }
                        const openaiKey = process.env.OPENAI_API_KEY;
                        if (!openaiKey) {
                            toolResult = JSON.stringify({ success: false, message: 'OPENAI_API_KEY no está configurada para generar imágenes.' });
                            break;
                        }

                        let imagePayload = null;
                        try {
                            const genRes = await axios.post('https://api.openai.com/v1/images/generations', {
                                model: 'gpt-image-1',
                                prompt: imgPrompt,
                                n: 1,
                                size: '1024x1024'
                            }, {
                                headers: { 'Authorization': `Bearer ${openaiKey}`, 'Content-Type': 'application/json' }
                            });
                            imagePayload = genRes.data?.data?.[0]?.b64_json || genRes.data?.data?.[0]?.url;
                        } catch (gptImgErr) {
                            console.warn('[Agent Service] gpt-image-1 failed, falling back to dall-e-3:', gptImgErr.response?.data || gptImgErr.message);
                            const dalleRes = await axios.post('https://api.openai.com/v1/images/generations', {
                                model: 'dall-e-3',
                                prompt: imgPrompt,
                                n: 1,
                                size: '1024x1024',
                                response_format: 'b64_json'
                            }, {
                                headers: { 'Authorization': `Bearer ${openaiKey}`, 'Content-Type': 'application/json' }
                            });
                            imagePayload = dalleRes.data?.data?.[0]?.b64_json || dalleRes.data?.data?.[0]?.url;
                        }

                        if (!imagePayload) {
                            toolResult = JSON.stringify({ success: false, message: 'No se pudo obtener la imagen generada.' });
                            break;
                        }

                        const recipient = target_phone ? target_phone.replace(/\D/g, '') : ADMINS.EL_JEFE;
                        await sendImage(recipient, imagePayload, imgCaption);
                        toolResult = JSON.stringify({ success: true, message: 'Imagen generada y enviada por WhatsApp exitosamente.' });
                        break;
                    }
                    case 'edit_client':
                        const { phone, fieldsJSON } = parsed.parameters;
                        // Execute SQL Edit
                        const sets = [];
                        const vals = [];
                        let idx = 1;
                        for (const [k, v] of Object.entries(fieldsJSON)) {
                            sets.push(`${k} = $${idx}`);
                            vals.push(v);
                            idx++;
                        }
                        vals.push(phone.replace(/\D/g, ''));
                        const updateQuery = `UPDATE clients SET ${sets.join(', ')} WHERE phone = $${idx}`;
                        await query(updateQuery, vals);
                        toolResult = 'Cliente actualizado con éxito en Base de Datos.';
                        break;
                    case 'create_financial_sheet': {
                        const sheetName = 'Registro Financiero EVA';
                        let spreadsheetId = await googleService.findSpreadsheetByName(profileKey, sheetName);
                        if (!spreadsheetId) {
                            spreadsheetId = await googleService.createSpreadsheet(profileKey, sheetName);
                            toolResult = JSON.stringify({ success: true, message: `Documento '${sheetName}' creado exitosamente en tu Google Drive.` });
                        } else {
                            toolResult = JSON.stringify({ success: true, message: `El documento '${sheetName}' ya existe en tu Google Drive.` });
                        }
                        break;
                    }
                    case 'get_bcv_rate': {
                        const rate = await getBCVRate();
                        if (rate) {
                            toolResult = JSON.stringify({ success: true, rate: rate, message: `La tasa actual del BCV es ${rate} VES por USD.` });
                        } else {
                            toolResult = JSON.stringify({ success: false, message: 'No se pudo obtener la tasa en este momento.' });
                        }
                        break;
                    }
                    case 'get_current_balance': {
                        const targetAccount = parsed.parameters?.account;
                        const rate = await getBCVRate() || 1;

                        let querySql = `
                            SELECT 
                                account_name,
                                COALESCE(SUM(
                                    CASE 
                                        WHEN type IN ('INGRESO', 'ENTRADA', 'TRANSFERENCIA_ENTRADA', 'AJUSTE_POSITIVO') THEN amount_usd 
                                        WHEN type IN ('GASTO', 'SALIDA', 'TRANSFERENCIA_SALIDA', 'AJUSTE_NEGATIVO', 'COMISION_BANCARIA') THEN -amount_usd 
                                        ELSE 0 
                                    END
                                ), 0) as balance_usd
                            FROM financial_ledger
                        `;
                        const params = [];
                        if (targetAccount) {
                            querySql += ` WHERE LOWER(account_name) = LOWER($1)`;
                            params.push(targetAccount);
                        }
                        querySql += ` GROUP BY account_name`;

                        const res = await query(querySql, params);

                        let accountsMap = {};
                        let totalUsd = 0;
                        for (const row of res.rows) {
                            const bUsd = parseFloat(row.balance_usd);
                            accountsMap[row.account_name] = {
                                balance_usd: bUsd,
                                balance_ves: bUsd * rate
                            };
                            totalUsd += bUsd;
                        }

                        if (targetAccount) {
                            const accData = accountsMap[targetAccount] || { balance_usd: 0, balance_ves: 0 };
                            toolResult = JSON.stringify({
                                success: true,
                                account: targetAccount,
                                balance_usd: parseFloat(accData.balance_usd.toFixed(2)),
                                balance_ves: parseFloat(accData.balance_ves.toFixed(2)),
                                total_all_accounts_usd: parseFloat(totalUsd.toFixed(2)),
                                total_all_accounts_ves: parseFloat((totalUsd * rate).toFixed(2))
                            });
                        } else {
                            toolResult = JSON.stringify({
                                success: true,
                                accounts: accountsMap,
                                total_all_accounts_usd: parseFloat(totalUsd.toFixed(2)),
                                total_all_accounts_ves: parseFloat((totalUsd * rate).toFixed(2))
                            });
                        }
                        break;
                    }
                    case 'reconcile_account_balance': {
                        const { account, real_balance, currency } = parsed.parameters || {};
                        if (!account || real_balance === undefined) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros requeridos: account o real_balance.' });
                            break;
                        }

                        const targetAccount = account;
                        const targetBalance = parseFloat(real_balance);
                        const isVES = (currency || 'VES').toUpperCase() === 'VES';
                        const rate = await getBCVRate() || 1;

                        // 1. Get current balance from DB
                        const currRes = await query(`
                            SELECT 
                                COALESCE(SUM(
                                    CASE 
                                        WHEN type IN ('INGRESO', 'ENTRADA', 'TRANSFERENCIA_ENTRADA', 'AJUSTE_POSITIVO') THEN amount_usd 
                                        WHEN type IN ('GASTO', 'SALIDA', 'TRANSFERENCIA_SALIDA', 'AJUSTE_NEGATIVO', 'COMISION_BANCARIA') THEN -amount_usd 
                                        ELSE 0 
                                    END
                                ), 0) as balance_usd
                            FROM financial_ledger
                            WHERE LOWER(account_name) = LOWER($1)
                        `, [targetAccount]);

                        const currentBalanceUsd = parseFloat(currRes.rows[0]?.balance_usd || 0);
                        const currentBalanceVes = currentBalanceUsd * rate;

                        const targetBalanceUsd = isVES ? (targetBalance / rate) : targetBalance;
                        const targetBalanceVes = isVES ? targetBalance : (targetBalance * rate);

                        const diffUsd = targetBalanceUsd - currentBalanceUsd;
                        const diffVes = isVES ? (targetBalance - currentBalanceVes) : (diffUsd * rate);

                        if (Math.abs(diffUsd) < 0.005) {
                            toolResult = JSON.stringify({
                                success: true,
                                message: `El saldo de ${targetAccount} ya se encuentra exactamente cuadrado con el banco.`,
                                account: targetAccount,
                                saldo_actual_usd: `$${currentBalanceUsd.toFixed(2)} USD`,
                                saldo_actual_ves: `Bs. ${new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2 }).format(currentBalanceVes)} VES`
                            });
                            break;
                        }

                        let adjustType = '';
                        let adjustConcept = '';

                        if (diffUsd < 0) {
                            // Missing money = hidden bank commissions/charges
                            adjustType = 'COMISION_BANCARIA';
                            adjustConcept = `Ajuste por comisiones bancarias no registradas (${targetAccount})`;
                        } else {
                            // Surplus money
                            adjustType = 'AJUSTE_POSITIVO';
                            adjustConcept = `Ajuste de saldo (Sobrante/Nivelación ${targetAccount})`;
                        }

                        const absDiffUsd = Math.abs(diffUsd);
                        const absDiffVes = Math.abs(diffVes);

                        await query(`
                            INSERT INTO financial_ledger (type, concept, amount_usd, amount_ves, exchange_rate, account_name, created_at)
                            VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
                        `, [adjustType, adjustConcept, absDiffUsd, absDiffVes, rate, targetAccount]);

                        toolResult = JSON.stringify({
                            success: true,
                            message: `Cuenta ${targetAccount} conciliada con éxito.`,
                            account: targetAccount,
                            tipo_ajuste: adjustType,
                            diferencia_aplicada: {
                                usd: `$${absDiffUsd.toFixed(2)} USD`,
                                ves: `Bs. ${new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2 }).format(absDiffVes)} VES`
                            },
                            nuevo_saldo_exacto: {
                                usd: `$${targetBalanceUsd.toFixed(2)} USD`,
                                ves: `Bs. ${new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2 }).format(targetBalanceVes)} VES`
                            }
                        });
                        break;
                    }
                    case 'get_historical_bcv_rate': {
                        let queryDate = parsed.parameters.date_string;
                        try {
                            let result = await query(`SELECT rate_ves, date FROM exchange_rates_history WHERE date = $1::date`, [queryDate]);
                            if (result.rows.length > 0) {
                                toolResult = JSON.stringify({ success: true, rate: result.rows[0].rate_ves, date: result.rows[0].date });
                            } else {
                                toolResult = JSON.stringify({ success: false, message: 'No hay registro de la tasa BCV para esa fecha en la base de datos.' });
                            }
                        } catch (e) {
                            toolResult = JSON.stringify({ success: false, message: 'Formato de fecha inválido o error en consulta. Usa YYYY-MM-DD.' });
                        }
                        break;
                    }
                    case 'get_bcv_rate_range': {
                        const { start_date, end_date } = parsed.parameters;
                        try {
                            let result = await query(`SELECT date, rate_ves FROM exchange_rates_history WHERE date >= $1::date AND date <= $2::date ORDER BY date ASC`, [start_date, end_date]);
                            if (result.rows.length > 0) {
                                toolResult = JSON.stringify({ success: true, rates: result.rows });
                            } else {
                                toolResult = JSON.stringify({ success: false, message: 'No se encontraron tasas para ese rango de fechas.' });
                            }
                        } catch (e) {
                            toolResult = JSON.stringify({ success: false, message: 'Formato de fecha inválido. Usa YYYY-MM-DD.' });
                        }
                        break;
                    }
                    case 'convert_currency': {
                        const { amount, from_currency, to_currency, use_historical_date } = parsed.parameters;
                        let rate = null;
                        if (use_historical_date) {
                            try {
                                let r = await query(`SELECT rate_ves FROM exchange_rates_history WHERE date = $1::date`, [use_historical_date]);
                                if (r.rows.length > 0) rate = parseFloat(r.rows[0].rate_ves);
                            } catch (e) { }
                        }
                        if (!rate) {
                            rate = await getBCVRate();
                        }
                        if (!rate) {
                            toolResult = JSON.stringify({ success: false, message: 'No se pudo obtener la tasa BCV.' });
                            break;
                        }
                        const amt = parseFloat(amount);
                        let resultAmt = 0;
                        if (from_currency.toUpperCase() === 'VES' && to_currency.toUpperCase() === 'USD') {
                            resultAmt = amt / rate;
                        } else if (from_currency.toUpperCase() === 'USD' && to_currency.toUpperCase() === 'VES') {
                            resultAmt = amt * rate;
                        } else {
                            resultAmt = amt; // Same
                        }
                        toolResult = JSON.stringify({ success: true, original: `${amt} ${from_currency}`, converted: `${resultAmt.toFixed(2)} ${to_currency}`, rate_used: rate });
                        break;
                    }
                    case 'get_financial_summary': {
                        const { start_date, end_date } = parsed.parameters;
                        if (!start_date || !end_date) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan parámetros start_date o end_date.' });
                            break;
                        }
                        const summaryData = await getFinancialSummary(start_date, end_date);
                        toolResult = JSON.stringify(summaryData);
                        break;
                    }
                    case 'reset_financial_ledger': {
                        try {
                            await query('ALTER TABLE public.financial_ledger DROP CONSTRAINT IF EXISTS financial_ledger_type_check;');
                            await query('TRUNCATE TABLE public.financial_ledger;');
                            toolResult = JSON.stringify({ success: true, message: 'El historial financiero ha sido borrado exitosamente.' });
                        } catch (err) {
                            toolResult = JSON.stringify({ success: false, message: 'Error al intentar borrar el historial financiero: ' + err.message });
                        }
                        break;
                    }
                    case 'log_multiple_transactions': {
                        const { transactions } = parsed.parameters;
                        if (!transactions || !Array.isArray(transactions) || transactions.length === 0) {
                            toolResult = JSON.stringify({ success: false, message: 'Faltan transacciones o el formato no es un arreglo.' });
                            break;
                        }

                        // Get BCV Rate
                        const rate = await getBCVRate();
                        if (!rate) {
                            toolResult = JSON.stringify({ success: false, message: 'No se pudo obtener la tasa BCV actual. Intenta más tarde.' });
                            break;
                        }

                        // ----- STEP 1: Postgres -----
                        let successCount = 0;
                        for (const tx of transactions) {
                            const { type, concept, amount, currency, account, amount_usd, amount_ves, exchange_rate } = tx;
                            if (!type || !concept || (amount === undefined && amount_usd === undefined && amount_ves === undefined)) continue;

                            let parsedAmount = parseFloat(amount || 0);
                            let rateToUse = parseFloat(exchange_rate) || rate;

                            let finalAmountVES = 0;
                            let finalAmountUSD = 0;

                            if (amount_usd !== undefined && amount_ves !== undefined) {
                                finalAmountUSD = parseFloat(amount_usd);
                                finalAmountVES = parseFloat(amount_ves);
                            } else if (currency && currency.toUpperCase() === 'USD') {
                                finalAmountUSD = parsedAmount;
                                finalAmountVES = parsedAmount * rateToUse;
                            } else {
                                finalAmountVES = parsedAmount;
                                finalAmountUSD = rateToUse > 0 ? (parsedAmount / rateToUse) : 0;
                            }

                            let accountName = account || 'Efectivo';

                            await query(`
                                INSERT INTO financial_ledger (type, concept, amount_ves, amount_usd, exchange_rate, account_name)
                                VALUES ($1, $2, $3, $4, $5, $6)
                            `, [type.toUpperCase(), concept, finalAmountVES, finalAmountUSD, rateToUse, accountName]);
                            successCount++;
                        }

                        // ----- STEP 2: Google Sheets Backup -----
                        try {
                            const sheetName = 'Registro Financiero EVA';
                            let spreadsheetId = await googleService.findSpreadsheetByName(profileKey, sheetName);
                            if (!spreadsheetId) {
                                spreadsheetId = await googleService.createSpreadsheet(profileKey, sheetName);
                            }

                            const now = new Date();
                            const currentMonthName = now.toLocaleDateString('es-VE', { month: 'long', year: 'numeric' }).replace(/^\w/, c => c.toUpperCase());
                            const sheets = await googleService.getSpreadsheetSheets(profileKey, spreadsheetId);
                            const sheetExists = sheets.some(s => s.properties.title === currentMonthName);

                            if (!sheetExists) {
                                await googleService.addSheet(profileKey, spreadsheetId, currentMonthName);
                                await googleService.appendSheetRow(profileKey, spreadsheetId, `'${currentMonthName}'!A1`, [
                                    ['FECHA', 'CONCEPTO', 'ENTRADA', 'SALIDA', '={"SALDO"; ARRAYFORMULA(IF(C2:C&D2:D="", "", SUMIF(ROW(C2:C), "<="&ROW(C2:C), C2:C) - SUMIF(ROW(D2:D), "<="&ROW(D2:D), D2:D)))}', 'TASA', '={"DOLARES"; ARRAYFORMULA(IF(E2:E&F2:F="", "", IF(F2:F>0, E2:E/F2:F, "")))}']
                                ]);
                            }

                            const rowsToAppend = [];
                            const dateStr = now.toLocaleDateString('es-VE', { day: '2-digit', month: 'short' });
                            for (const tx of transactions) {
                                const { type, concept, amount, currency } = tx;
                                if (!type || !concept || amount === undefined || !currency) continue;
                                const parsedAmount = parseFloat(amount);
                                if (isNaN(parsedAmount)) continue;

                                let amountVES = currency.toUpperCase() === 'USD' ? parsedAmount * rate : parsedAmount;
                                let entrada = type.toUpperCase() === 'ENTRADA' ? amountVES : '';
                                let salida = type.toUpperCase() === 'SALIDA' ? amountVES : '';

                                rowsToAppend.push([dateStr, concept, entrada, salida, '', rate, '']);
                            }

                            if (rowsToAppend.length > 0) {
                                await googleService.appendSheetRow(profileKey, spreadsheetId, `'${currentMonthName}'!A1`, rowsToAppend);
                            }
                        } catch (sheetErr) {
                            console.error('[Agent Loop] Sheets backup failed:', sheetErr.message);
                        }

                        // ----- RETURN RESULT -----
                        if (successCount > 0) {
                            // Fetch fresh account balances
                            const allAccountsRes = await query(`
                                SELECT 
                                    account_name,
                                    COALESCE(SUM(
                                        CASE 
                                            WHEN type IN ('INGRESO', 'ENTRADA', 'TRANSFERENCIA_ENTRADA', 'AJUSTE_POSITIVO') THEN amount_usd 
                                            WHEN type IN ('GASTO', 'SALIDA', 'TRANSFERENCIA_SALIDA', 'AJUSTE_NEGATIVO', 'COMISION_BANCARIA') THEN -amount_usd 
                                            ELSE 0 
                                        END
                                    ), 0) as balance_usd
                                FROM financial_ledger
                                GROUP BY account_name
                            `);

                            let balancesSummary = {};
                            let grandTotalUsd = 0;
                            for (const row of allAccountsRes.rows) {
                                const val = parseFloat(row.balance_usd);
                                balancesSummary[row.account_name] = {
                                    usd: parseFloat(val.toFixed(2)),
                                    ves: parseFloat((val * rate).toFixed(2))
                                };
                                grandTotalUsd += val;
                            }

                            // Determine primary account affected
                            const primaryAccount = transactions[0]?.account || 'Efectivo';
                            const primaryAccData = balancesSummary[primaryAccount] || { usd: 0, ves: 0 };

                            toolResult = JSON.stringify({
                                success: true,
                                message: `Se registraron ${successCount} transacciones correctamente.`,
                                cuenta_afectada: primaryAccount,
                                saldo_cuenta: {
                                    usd: `$${primaryAccData.usd.toFixed(2)} USD`,
                                    ves: `Bs. ${new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2 }).format(primaryAccData.ves)} VES`
                                },
                                saldo_total_global: {
                                    usd: `$${grandTotalUsd.toFixed(2)} USD`,
                                    ves: `Bs. ${new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2 }).format(grandTotalUsd * rate)} VES`
                                }
                            });
                        } else {
                            toolResult = JSON.stringify({ success: false, message: 'Ninguna transacción fue válida para registrar.' });
                        }

                        break;
                    }
                    default:
                        toolResult = 'Error: Herramienta no reconocida.';
                }
            } catch (err) {
                console.error(`[Agent Loop] Error running tool "${parsed.action}":`, err);
                toolResult = `Error ejecutando la herramienta: ${err.message}`;
            }

            console.log(`[Agent Loop] Tool Result:`, toolResult);

            // Log tool execution to database
            await query(
                'INSERT INTO arc_logs (session_id, sender, message_content, tool_used) VALUES ($1, $2, $3, $4)',
                [sessionId, 'System', `Resultado de herramienta: ${parsed.action}`, parsed.action]
            );

            // Append Tool Result to Prompt for next loop cycle
            currentPrompt += `\n\n[SISTEMA - RESULTADO DE HERRAMIENTA "${parsed.action}"]:
${toolResult}

Continúa razonando y devuelve el JSON correspondiente.`;
        }

        // Send response back to Admin
        if (isAudio) {
            try {
                await sendVoiceNote(remoteJid, finalResponse);
            } catch (e) {
                console.error('[Agent Service] Failed to send admin voice note:', e);
                await sendMessage(remoteJid, finalResponse); // fallback
            }
        } else {
            await sendMessage(remoteJid, finalResponse);
        }

        // Save Eva reply to history logs
        await query(
            'INSERT INTO arc_logs (session_id, sender, message_content) VALUES ($1, $2, $3)',
            [sessionId, 'Eva', finalResponse]
        );

    } catch (error) {
        console.error('[Agent Service] Error in Admin processing:', error.stack || error);
        await sendMessage(remoteJid, `Jefe, ocurrió un detalle procesando su solicitud: ${error.message || 'Error interno'}. Por favor revise el log.`);
    }
};

/**
 * Gather complete Client Account and Contract context details
 */
export const getClientContext = async (phone) => {
    try {
        const cleanPhone = phone.replace(/\D/g, '');
        const suffix = cleanPhone.length >= 7 ? cleanPhone.substring(cleanPhone.length - 7) : cleanPhone;
        const phoneWithoutCountry = cleanPhone.length > 10 ? cleanPhone.slice(-10) : cleanPhone;

        const clientRes = await query(`
            SELECT c.*,
            COALESCE(
                json_agg(
                    json_build_object(
                        'id', s.id,
                        'nombre', s.name,
                        'costo_mensual', s.cost,
                        'special_price', s.special_price,
                        'moneda', s.currency,
                        'estado', s.status,
                        'vencimiento', s.expiration_date,
                        'estado_pago', CASE 
                                   WHEN s.expiration_date IS NULL OR (s.expiration_date + INTERVAL '5 days') < CURRENT_DATE THEN 'MOROSO'
                                   WHEN ((s.expiration_date + INTERVAL '5 days') >= CURRENT_DATE AND s.expiration_date < CURRENT_DATE)
                                       OR (s.expiration_date >= CURRENT_DATE AND s.expiration_date <= (CURRENT_DATE + INTERVAL '3 days')) THEN 'PROXIMO'
                                   ELSE 'AL DIA'
                               END,
                        'dias_vencido', CASE 
                                   WHEN s.expiration_date < CURRENT_DATE THEN CURRENT_DATE - s.expiration_date
                                   ELSE 0
                               END
                    )
                ) FILTER(WHERE s.id IS NOT NULL),
                '[]'
            ) as servicios,
            COALESCE(SUM(
                CASE 
                    WHEN s.renewal_day = 30 THEN
                        (COALESCE(s.special_price, s.cost) / 30.0 * (s.expiration_date - s.created_at::DATE + 1)) +
                        (COALESCE(s.special_price, s.cost) * FLOOR(EXTRACT(YEAR FROM AGE(CURRENT_DATE, s.expiration_date)) * 12 + EXTRACT(MONTH FROM AGE(CURRENT_DATE, s.expiration_date))))
                    ELSE
                        COALESCE(s.special_price, s.cost) * GREATEST(1, (EXTRACT(YEAR FROM AGE(CURRENT_DATE, s.expiration_date)) * 12 + EXTRACT(MONTH FROM AGE(CURRENT_DATE, s.expiration_date))))
                END
            ) FILTER(WHERE s.status = 'ACTIVE' AND s.expiration_date < CURRENT_DATE), 0) as deuda_total
            FROM clients c
            LEFT JOIN services s ON s.client_id = c.id
            WHERE regexp_replace(c.phone, '[^0-9]', '', 'g') LIKE $1 OR regexp_replace(c.phone, '[^0-9]', '', 'g') = $2
            GROUP BY c.id
            LIMIT 1
        `, [`%${suffix}`, cleanPhone]);

        const client = clientRes.rows[0];
        if (!client) {
            return { cliente_existe: false, deuda_total: 0, servicios: [] };
        }

        // Fetch last payment details
        const paymentRes = await query(`
            SELECT amount, payment_date, payment_method 
            FROM payments 
            WHERE client_id = $1 
            ORDER BY payment_date DESC LIMIT 1
        `, [client.id]);

        const row = paymentRes.rows[0];
        const lastPayment = row ? {
            monto: row.amount,
            fecha: row.payment_date,
            metodo: row.payment_method
        } : null;

        return {
            cliente_existe: true,
            client_id: client.id,
            client_name: client.name,
            email: client.email,
            servicios: client.servicios,
            deuda_total: parseFloat(client.deuda_total).toFixed(2),
            ultimo_pago: lastPayment
        };
    } catch (err) {
        console.error('[Agent Service] Error getting client context:', err);
        return { cliente_existe: false, deuda_total: 0, servicios: [] };
    }
};

/**
 * Search clients by name
 */
export const searchClientByName = async (name) => {
    try {
        const result = await query(
            'SELECT id, name, phone, email FROM clients WHERE name ILIKE $1 AND is_active = true',
            [`%${name}%`]
        );
        return result.rows;
    } catch (error) {
        console.error('[Agent Service] Error searching client by name:', error);
        return [];
    }
};

/**
 * Register client payment and notify client via email and WhatsApp
 */
export const registerClientPayment = async (clientId, amount, currency, reference, notes, accountName = 'Efectivo') => {
    try {
        // 1. Fetch client details
        const clientRes = await query('SELECT id, name, phone, email FROM clients WHERE id = $1', [clientId]);
        const client = clientRes.rows[0];
        if (!client) {
            return { success: false, message: 'Cliente no localizado en la base de datos.' };
        }

        // 2. Find active service
        const serviceResult = await query('SELECT id, name FROM services WHERE client_id = $1 AND status = \'ACTIVE\' LIMIT 1', [clientId]);
        const service = serviceResult.rows[0];
        const serviceId = service?.id || null;

        // 3. Register payment in database
        await query(`
            INSERT INTO payments (client_id, service_id, amount, status, payment_method, due_date, notes)
            VALUES ($1, $2, $3, 'PAID', $4, CURRENT_DATE, $5)
        `, [clientId, serviceId, amount, accountName, `Registrado por EVA vía WhatsApp. Ref: ${reference}. Nota: ${notes || 'N/A'}`]);

        // 4. Update service expiration date and last payment date
        if (serviceId) {
            await query(`
                UPDATE services 
                SET last_payment_date = CURRENT_DATE,
                    expiration_date = COALESCE(expiration_date, CURRENT_DATE) + INTERVAL '1 month'
                WHERE id = $1
            `, [serviceId]);
        }

        // 5. Register in Financial Ledger
        let amount_usd = 0;
        let amount_ves = 0;
        let rate = 0;

        if (currency.toUpperCase() === 'VES') {
            rate = await getBCVRate() || 1;
            amount_ves = amount;
            amount_usd = amount / rate;
        } else {
            rate = await getBCVRate() || 1;
            amount_usd = amount;
            amount_ves = amount * rate;
        }

        const concept = `Pago de servicio: ${client.name} ${service ? '(' + service.name + ')' : ''}`;
        await query(`
            INSERT INTO financial_ledger (type, concept, amount_usd, amount_ves, exchange_rate, account_name, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
        `, ['INGRESO', concept, amount_usd, amount_ves, rate, accountName]);

        // 6. Send Confirmation WhatsApp to the Client
        const clientJid = `${client.phone}@s.whatsapp.net`;
        const whatsappMessage = `¡Hola ${client.name}! ✅ Tu pago de *${amount} ${currency}* (Ref: ${reference}) ha sido recibido y registrado con éxito. \n\nTu servicio se encuentra activo y al día. ¡Gracias por confiar en Adriel's Systems! ✨`;
        await sendMessage(clientJid, whatsappMessage);

        // 6. Send HTML Confirmation Email to the Client (if email exists)
        let emailSent = false;
        if (client.email && client.email.trim() !== '') {
            const emailHtml = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 25px; border: 1px solid #e1e8ed; border-radius: 12px; background-color: #ffffff; color: #2C3E50;">
                    <div style="text-align: center; border-bottom: 2px solid #3498DB; padding-bottom: 15px; margin-bottom: 20px;">
                        <h2 style="color: #3498DB; margin: 0; font-size: 24px;">Adriel's Systems</h2>
                        <p style="margin: 5px 0 0 0; font-size: 14px; color: #7F8C8D;">Comprobante de Registro de Pago</p>
                    </div>
                    <p style="font-size: 16px; line-height: 1.5;">Estimado/a <strong>${client.name}</strong>,</p>
                    <p style="font-size: 15px; line-height: 1.5; color: #34495E;">Le confirmamos que hemos recibido y registrado su pago con éxito en nuestro sistema administrativo:</p>
                    
                    <div style="background-color: #F8F9FA; border-left: 4px solid #3498DB; padding: 15px; margin: 20px 0; border-radius: 4px;">
                        <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                            <tr>
                                <td style="padding: 6px 0; font-weight: bold; color: #7F8C8D; width: 40%;">Monto Registrado:</td>
                                <td style="padding: 6px 0; font-weight: bold; color: #2C3E50; font-size: 16px;">${amount} ${currency}</td>
                            </tr>
                            <tr>
                                <td style="padding: 6px 0; font-weight: bold; color: #7F8C8D;">Referencia:</td>
                                <td style="padding: 6px 0; color: #2C3E50;">${reference}</td>
                            </tr>
                            <tr>
                                <td style="padding: 6px 0; font-weight: bold; color: #7F8C8D;">Fecha de Registro:</td>
                                <td style="padding: 6px 0; color: #2C3E50;">${new Date().toLocaleDateString('es-VE')}</td>
                            </tr>
                            ${service ? `
                            <tr>
                                <td style="padding: 6px 0; font-weight: bold; color: #7F8C8D;">Servicio Renovado:</td>
                                <td style="padding: 6px 0; color: #2C3E50;">${service.name}</td>
                            </tr>
                            ` : ''}
                        </table>
                    </div>
                    
                    <p style="font-size: 15px; line-height: 1.5; color: #34495E;">Su servicio ha sido renovado y se encuentra activo y al día. Agradecemos enormemente su puntualidad y confianza en nuestras soluciones.</p>
                    
                    <div style="text-align: center; margin-top: 30px; padding-top: 15px; border-top: 1px solid #ECF0F1; font-size: 12px; color: #BDC3C7;">
                        <p style="margin: 0;">Este correo ha sido generado y enviado automáticamente por EVA, la asistente virtual de Adriel's Systems.</p>
                        <p style="margin: 5px 0 0 0;">© ${new Date().getFullYear()} Adriel's Systems. Todos los derechos reservados.</p>
                    </div>
                </div>
            `;

            try {
                await googleService.sendEmail('JEFE', client.email, 'Confirmación de Pago - Adriel\'s Systems', emailHtml);
                emailSent = true;
                console.log(`[Agent Service] Confirmation email sent to ${client.email}`);
            } catch (emailErr) {
                console.error('[Agent Service] Error sending confirmation email:', emailErr.message);
            }
        }

        return { success: true, message: 'Pago registrado, servicio extendido y notificaciones enviadas.', email_enviado: emailSent };
    } catch (error) {
        console.error('[Agent Service] Error registering client payment:', error);
        return { success: false, message: error.message };
    }
};

/**
 * Fetch billing summary for all active services/clients
 */
export const getBillingSummary = async () => {
    try {
        const result = await query(`
            SELECT 
                c.name as client_name,
                c.phone,
                s.name as service_name,
                s.expiration_date,
                CASE 
                    WHEN s.expiration_date IS NULL OR (s.expiration_date + INTERVAL '5 days') < CURRENT_DATE THEN 'MOROSO'
                    WHEN ((s.expiration_date + INTERVAL '5 days') >= CURRENT_DATE AND s.expiration_date < CURRENT_DATE) THEN 'EN GRACIA'
                    WHEN (s.expiration_date >= CURRENT_DATE AND s.expiration_date <= (CURRENT_DATE + INTERVAL '3 days')) THEN 'PROXIMO'
                    ELSE 'AL DIA'
                END as status,
                CASE 
                    WHEN s.expiration_date < CURRENT_DATE THEN CURRENT_DATE - s.expiration_date
                    ELSE 0
                END as days_overdue,
                COALESCE(
                    COALESCE(s.special_price, s.cost) * 
                    CASE 
                        WHEN s.expiration_date IS NULL THEN 1
                        WHEN CURRENT_DATE >= s.expiration_date THEN 
                            (EXTRACT(YEAR FROM AGE(CURRENT_DATE, s.expiration_date)) * 12 + EXTRACT(MONTH FROM AGE(CURRENT_DATE, s.expiration_date)) + 1)
                        ELSE 0
                    END, 0
                ) as amount_due,
                s.currency
            FROM services s
            JOIN clients c ON s.client_id = c.id
            WHERE s.status = 'ACTIVE' AND c.is_active = true
            ORDER BY s.expiration_date ASC
        `);

        return result.rows;
    } catch (error) {
        console.error('[Agent Service] Error getting billing summary:', error);
        return [];
    }
};

/**
 * Process public website chatbot message using EVA's cognitive engine
 */
export const processWebChatMessage = async (sessionId, messageText) => {
    try {
        console.log(`[Agent Service] Processing web chat for session: ${sessionId}. Message: "${messageText}"`);

        // 1. Fetch chat history for this web session (safe fallback if DB is offline)
        let history = [];
        try {
            const logHistory = await query(
                'SELECT sender, message_content FROM conversations WHERE session_id = $1 ORDER BY timestamp DESC LIMIT 8',
                [sessionId]
            );
            history = logHistory.rows.reverse().map(l => ({
                role: l.sender === 'User' ? 'user' : 'assistant',
                content: l.message_content
            }));
        } catch (dbErr) {
            console.warn('[Agent Service] DB unavailable for chat history:', dbErr.message);
        }

        // 2. Save current User message to Database (non-blocking)
        try {
            await query(
                'INSERT INTO conversations (session_id, sender, message_content) VALUES ($1, $2, $3)',
                [sessionId, 'User', messageText]
            );
        } catch (dbErr) {
            // DB offline locally, continue gracefully
        }

        // 3. Define the Web EVA system instructions
        const systemMessage = `Eres EVA, la asistente virtual de Adriel's Systems. Tu misión: atender visitantes del sitio web con calidez y guiarlos a agendar una cita o contratar un servicio.

TONO Y ESTILO (CRÍTICO):
- Respuestas MUY CORTAS: máximo 2-3 oraciones por mensaje. Directo y cálido.
- Lenguaje simple. Sin tecnicismos. Como si hablaras con alguien que no sabe de tecnología.
- Sin listas largas con bullets. Si mencionas servicios, hazlo en texto corrido, máximo 2-3 ejemplos.
- Emojis sutiles solo cuando aporten calidez (😊 ✨). Máximo 1-2 por mensaje.
- No te presentes en cada mensaje. Conversa de forma natural y continua.
- Habla siempre en español.

SERVICIOS (en palabras simples si preguntan):
- Páginas web y aplicaciones hechas a la medida.
- Bots de WhatsApp y asistentes de IA para negocios.
- Conexión de sistemas y automatizaciones.
- Servidores y soporte tecnológico.

REGLAS DE NEGOCIO:
1. Pagos: PayPal, Zelle, Pago Móvil y Binance. No des números; al agendar, el equipo los contactará.
2. Rutas de Contacto (Calendario vs WhatsApp): Analiza la intención del cliente:
   - Si quiere una cotización detallada, asesoría profunda o habla de un proyecto complejo: ofrécele una reunión y es OBLIGATORIO que termines tu mensaje con este formato exacto: [MOSTRAR_CALENDARIO][MOTIVO: Resumen corto]. (Ejemplo: [MOSTRAR_CALENDARIO][MOTIVO: Cotización página web]).
   - Si tiene una duda muy rápida, sencilla, o exige inmediatez: ofrécele escribir a nuestro WhatsApp compartiendo este enlace: https://wa.me/584222476127?text=Hola,%20tengo%20una%20consulta (¡NUNCA uses [MOSTRAR_CALENDARIO] en este caso!).
3. Cita confirmada: Si el usuario dice "listo", "ya agendé" o da las gracias, asume que el sistema ya guardó la cita y envió el correo. Solo despídete amablemente. NUNCA vuelvas a usar [MOSTRAR_CALENDARIO] en esa situación.`;

        // 4. Combine history and current message for Gemini call
        const formattedHistory = [
            ...history,
            { role: 'user', content: messageText }
        ];

        // 5. Call LLM
        const replyText = await callLLM(systemMessage, formattedHistory);

        // 6. Detect calendar intent from EVA's response
        const showCalendar = replyText.includes('[MOSTRAR_CALENDARIO]');
        let reason = '';
        const reasonMatch = replyText.match(/\[MOTIVO:\s*([\s\S]*?)\]/i);
        if (reasonMatch) {
            reason = reasonMatch[1].trim();
        }

        const cleanReply = replyText.replace(/\[MOSTRAR_CALENDARIO\]/gi, '').replace(/\[MOTIVO:.*?\]/gi, '').trim();

        // 7. Save Eva's clean reply to Database (non-blocking)
        try {
            await query(
                'INSERT INTO conversations (session_id, sender, message_content) VALUES ($1, $2, $3)',
                [sessionId, 'Eva', cleanReply]
            );
        } catch (dbErr) {
            // DB offline locally, continue gracefully
        }

        return { response: cleanReply, showCalendar, reason };
    } catch (error) {
        console.error('[Agent Service] Error in web chat processing:', error);
        return { response: '¡Disculpa! Tuve un inconveniente técnico. Intenta de nuevo en un momento. 😊', showCalendar: false };
    }
};

/**
 * Standard HTTP REST call to DeepSeek or Gemini API
 */
const callLLM = async (systemPrompt, messages) => {
    // Filter out empty/null messages from DB history so Gemini & DeepSeek never reject the request
    const validMessages = (messages || [])
        .filter(m => typeof m?.content === 'string' && m.content.trim() !== '')
        .map(m => ({ role: m.role, content: m.content.trim() }));

    // If Gemini key exists, default to Gemini (flash) for fast & free/low cost
    if (GEMINI_API_KEY && GEMINI_API_KEY.trim() !== '') {
        try {
            const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`;

            // Format messages for Gemini API
            const contents = [
                {
                    role: 'user',
                    parts: [{ text: `SYSTEM INSTRUCTIONS:\n${systemPrompt}` }]
                },
                ...validMessages.map(m => ({
                    role: m.role === 'assistant' ? 'model' : 'user',
                    parts: [{ text: m.content }]
                }))
            ];

            const response = await axios.post(geminiUrl, { contents }, {
                headers: { 'Content-Type': 'application/json' }
            });

            return response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        } catch (error) {
            console.error('[Agent Service] Gemini API error, trying DeepSeek...', error.response?.data || error.message);
        }
    }

    // Fallback to DeepSeek/OpenAI
    if (!DEEPSEEK_API_KEY || DEEPSEEK_API_KEY.trim() === '') {
        throw new Error('No LLM API Key configured (neither GEMINI_API_KEY nor DEEPSEEK_API_KEY/OPENAI_API_KEY are set).');
    }

    try {
        const url = DEEPSEEK_API_KEY.includes('sk-') ? 'https://api.deepseek.com/chat/completions' : 'https://api.deepseek.com/v1/chat/completions';
        const model = DEEPSEEK_API_KEY.includes('sk-') ? 'deepseek-chat' : 'gpt-4o-mini';

        const payload = {
            model: model,
            messages: [
                { role: 'system', content: systemPrompt },
                ...validMessages
            ],
            temperature: 0.7
        };

        const response = await axios.post(url, payload, {
            headers: {
                'Authorization': `Bearer ${DEEPSEEK_API_KEY}`,
                'Content-Type': 'application/json'
            }
        });

        return response.data?.choices?.[0]?.message?.content || '';
    } catch (error) {
        console.error('[Agent Service] DeepSeek/OpenAI API error:', error.response?.data || error.message);
        throw new Error('LLM Service Unavailable');
    }
};

/**
 * Call LLM in structured JSON mode
 */
const callLLMJSON = async (prompt) => {
    if (GEMINI_API_KEY && GEMINI_API_KEY.trim() !== '') {
        try {
            const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`;
            const payload = {
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: {
                    responseMimeType: 'application/json'
                }
            };
            const response = await axios.post(geminiUrl, payload, {
                headers: { 'Content-Type': 'application/json' }
            });
            return response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        } catch (err) {
            console.error('[Agent Service] Gemini JSON API error, trying DeepSeek...', err.message);
        }
    }

    if (!DEEPSEEK_API_KEY || DEEPSEEK_API_KEY.trim() === '') {
        throw new Error('No LLM JSON API Key configured (neither GEMINI_API_KEY nor DEEPSEEK_API_KEY/OPENAI_API_KEY are set).');
    }

    try {
        const url = DEEPSEEK_API_KEY.includes('sk-') ? 'https://api.deepseek.com/chat/completions' : 'https://api.openai.com/v1/chat/completions';
        const model = DEEPSEEK_API_KEY.includes('sk-') ? 'deepseek-chat' : 'gpt-4o-mini';

        const payload = {
            model: model,
            messages: [{ role: 'user', content: prompt }],
            response_format: { type: 'json_object' }
        };

        const response = await axios.post(url, payload, {
            headers: {
                'Authorization': `Bearer ${DEEPSEEK_API_KEY}`,
                'Content-Type': 'application/json'
            }
        });

        return response.data?.choices?.[0]?.message?.content || '';
    } catch (error) {
        console.error('[Agent Service] DeepSeek JSON API error:', error.response?.data || error.message);
        throw new Error('LLM JSON Service Unavailable');
    }
};

/**
 * Automatically configure the webhook on Evolution API
 */
export const registerEvolutionWebhook = async () => {
    try {
        const appUrl = process.env.APP_URL || 'https://app.adrielssystems.com';
        const webhookUrl = `${appUrl}/api/webhooks/whatsapp`;

        console.log(`[Agent Service] Registering webhook in Evolution API... URL: ${webhookUrl}`);

        if (!EVOLUTION_API_KEY) {
            console.warn('[Agent Service] EVOLUTION_API_KEY is not defined. Webhook auto-registration skipped.');
            return;
        }

        const url = `${EVOLUTION_API_URL}/webhook/set/${INSTANCE_NAME}`;
        const payload = {
            webhook: {
                enabled: true,
                url: webhookUrl,
                byEvents: false,
                base64: false,
                events: [
                    "MESSAGES_UPSERT"
                ]
            }
        };

        const response = await axios.post(url, payload, {
            headers: {
                'apikey': EVOLUTION_API_KEY,
                'Content-Type': 'application/json'
            }
        });

        console.log('[Agent Service] Webhook registration response:', response.data);
    } catch (error) {
        console.error('[Agent Service] Failed to register webhook in Evolution API:', JSON.stringify(error.response?.data || error.message));
    }
};

/**
 * Fetch Current BCV Exchange Rate
 */
export const getBCVRate = async () => {
    try {
        const res = await axios.get('https://rates.dolarvzla.com/bcv/current.json');
        if (res.data && res.data.current && res.data.current.usd) {
            return parseFloat(res.data.current.usd);
        }
        return null;
    } catch (err) {
        console.error('[Agent Service] Error getting BCV rate:', err.message);
        return null;
    }
};
