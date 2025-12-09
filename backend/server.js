require('dotenv').config();

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const mysql = require('mysql2');

const app = express();
const PORT = process.env.PORT || 3000;

// Crear pool de conexiones MySQL (compatible con Planetscale)
const poolConfig = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'agenda_citas',
  port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
  timezone: 'Z'
};

if (process.env.DB_SSL === '1') {
  poolConfig.ssl = {
    // En muchos proveedores basta con esto
    rejectUnauthorized: true
  };
}

const pool = mysql.createPool(poolConfig).promise();

app.use(cors());
app.use(bodyParser.json());

// --------- UTILIDADES ---------

// Generar los horarios entre 10:30 y 17:30 cada 30 minutos
function generateSlots() {
  const slots = [];
  let hour = 10;
  let minute = 30;

  while (true) {
    const label =
      String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
    slots.push(label);

    if (hour === 17 && minute === 30) break;

    minute += 30;
    if (minute >= 60) {
      minute = 0;
      hour += 1;
    }
  }
  return slots;
}

const SLOTS = generateSlots();

// Verificar si la fecha es lunes a viernes
function isWeekday(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDay(); // 0 domingo, 1 lunes, ..., 6 sábado
  return day >= 1 && day <= 5;
}

// Obtener datos de staff desde la DB
async function getStaffById(staffId) {
  const [rows] = await pool.query(
    'SELECT id, name, whatsapp_number FROM staff WHERE id = ?',
    [staffId]
  );
  return rows[0] || null;
}

// --------- ENDPOINTS PÚBLICOS (para el frontend) ---------

// Disponibilidad de horarios
// GET /api/availability?staffId=maria&date=2025-01-20
app.get('/api/availability', async (req, res) => {
  const { staffId, date } = req.query;

  if (!staffId || !date) {
    return res
      .status(400)
      .json({ error: 'Se requieren los parámetros staffId y date' });
  }

  try {
    const staff = await getStaffById(staffId);
    if (!staff) {
      return res.status(400).json({ error: 'staffId inválido' });
    }

    if (!isWeekday(date)) {
      return res.json({ slots: [] });
    }

    const [rows] = await pool.query(
      'SELECT time FROM appointments WHERE staff_id = ? AND date = ?',
      [staffId, date]
    );

    const bookedTimes = rows.map(r => {
      const t = r.time;
      if (typeof t === 'string') return t.slice(0, 5);
      return t.toTimeString().slice(0, 5);
    });

    const slots = SLOTS.map(time => ({
      time,
      status: bookedTimes.includes(time) ? 'booked' : 'available'
    }));

    res.json({ slots });
  } catch (err) {
    console.error('Error en /api/availability:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Crear cita
// POST /api/appointments
app.post('/api/appointments', async (req, res) => {
  try {
    const {
      staffId,
      date,
      time,
      durationMinutes,
      nombreCompleto,
      cargo,
      telefono
    } = req.body;

    if (!staffId || !date || !time || !nombreCompleto || !cargo || !telefono) {
      return res
        .status(400)
        .json({ error: 'Faltan datos obligatorios en la solicitud' });
    }

    const staff = await getStaffById(staffId);
    if (!staff) {
      return res.status(400).json({ error: 'staffId inválido' });
    }

    if (!isWeekday(date)) {
      return res
        .status(400)
        .json({ error: 'Solo se pueden agendar citas de lunes a viernes' });
    }

    if (!SLOTS.includes(time)) {
      return res
        .status(400)
        .json({ error: 'Horario fuera del rango permitido' });
    }

    const dur = durationMinutes || 30;
    if (dur < 5 || dur > 30) {
      return res
        .status(400)
        .json({ error: 'La duración debe ser entre 5 y 30 minutos' });
    }

    // Intentar insertar la cita
    let result;
    try {
      [result] = await pool.query(
        `
        INSERT INTO appointments
          (staff_id, date, time, duration_minutes, nombre_completo, cargo, telefono)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
        [staffId, date, time, dur, nombreCompleto, cargo, telefono]
      );
    } catch (dbErr) {
      if (dbErr.code === 'ER_DUP_ENTRY') {
        return res
          .status(409)
          .json({ error: 'Ese horario ya está ocupado para esa persona' });
      }
      console.error('Error al insertar cita:', dbErr);
      return res.status(500).json({ error: 'Error al guardar la cita' });
    }

    const [rows] = await pool.query(
      `
      SELECT id, staff_id, date, time, duration_minutes,
             nombre_completo, cargo, telefono, created_at
      FROM appointments
      WHERE id = ?
      `,
      [result.insertId]
    );

    const appointment = rows[0];

    // Enviar notificación de WhatsApp
    sendWhatsAppNotification(appointment, staff).catch(err =>
      console.error('Error enviando WhatsApp:', err)
    );

    res.status(201).json({
      message: 'Cita agendada correctamente',
      appointment
    });
  } catch (err) {
    console.error('Error en /api/appointments:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// --------- ENDPOINTS ADMIN (para admin.html) ---------

// Lista de staff para filtros
app.get('/api/admin/staff', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name FROM staff ORDER BY name'
    );
    res.json({ staff: rows });
  } catch (err) {
    console.error('Error en /api/admin/staff:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Listar citas con filtros
// GET /api/admin/appointments?from=YYYY-MM-DD&to=YYYY-MM-DD&staffId=maria
app.get('/api/admin/appointments', async (req, res) => {
  try {
    let { from, to, staffId } = req.query;

    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, '0');
    const d = String(today.getDate()).padStart(2, '0');
    const todayStr = `${y}-${m}-${d}`;

    if (!from) from = todayStr;
    if (!to) to = todayStr;

    const params = [from, to];
    let sql = `
      SELECT
        a.id,
        a.date,
        a.time,
        a.duration_minutes,
        a.nombre_completo,
        a.cargo,
        a.telefono,
        s.name AS staff_name,
        s.id   AS staff_id
      FROM appointments a
      JOIN staff s ON a.staff_id = s.id
      WHERE a.date BETWEEN ? AND ?
    `;

    if (staffId) {
      sql += ' AND a.staff_id = ?';
      params.push(staffId);
    }

    sql += ' ORDER BY a.date ASC, a.time ASC';

    const [rows] = await pool.query(sql, params);
    res.json({ appointments: rows });
  } catch (err) {
    console.error('Error en /api/admin/appointments (GET):', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Cancelar cita
// DELETE /api/admin/appointments/:id
app.delete('/api/admin/appointments/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const [result] = await pool.query(
      'DELETE FROM appointments WHERE id = ?',
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Cita no encontrada' });
    }

    res.json({ message: 'Cita cancelada correctamente' });
  } catch (err) {
    console.error('Error en /api/admin/appointments (DELETE):', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// --------- WHATSAPP ---------

async function sendWhatsAppNotification(appointment, staff) {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;

  if (!phoneNumberId || !accessToken) {
    console.log('--- SIMULACIÓN WHATSAPP (sin credenciales) ---');
    console.log('Enviar a:', staff.whatsapp_number);
    console.log('Staff:', staff.name);
    console.log('Cita:', appointment);
    console.log('----------------------------------------------');
    return;
  }

  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;

  const dateValue = appointment.date;
  const timeValue = appointment.time;

  const dateStr =
    typeof dateValue === 'string'
      ? dateValue
      : dateValue.toISOString().slice(0, 10);

  const timeStr =
    typeof timeValue === 'string'
      ? timeValue.slice(0, 5)
      : timeValue.toTimeString().slice(0, 5);

  const text = `
Nueva cita agendada:

Con: ${staff.name}
Trabajador: ${appointment.nombre_completo}
Cargo: ${appointment.cargo}
Teléfono: ${appointment.telefono}
Fecha: ${dateStr}
Hora: ${timeStr}
Duración: ${appointment.duration_minutes} minutos
`.trim();

  const body = {
    messaging_product: 'whatsapp',
    to: staff.whatsapp_number,
    type: 'text',
    text: { body: text }
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errorData = await response.text();
    console.error('Error WhatsApp API:', errorData);
  }
}

// --------- INICIO DEL SERVIDOR ---------

app.get('/', (req, res) => {
  res.json({ status: 'OK', message: 'API de agenda de citas funcionando' });
});

app.listen(PORT, () => {
  console.log(`Servidor escuchando en puerto ${PORT}`);
});
