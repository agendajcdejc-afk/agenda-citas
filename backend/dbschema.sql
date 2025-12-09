-- Esquema para MySQL / Planetscale
CREATE TABLE IF NOT EXISTS staff (
  id VARCHAR(50) PRIMARY KEY,        -- 'maria', 'luis'
  name VARCHAR(255) NOT NULL,
  whatsapp_number VARCHAR(20) NOT NULL
);

CREATE TABLE IF NOT EXISTS appointments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  staff_id VARCHAR(50) NOT NULL,
  date DATE NOT NULL,
  time TIME NOT NULL,
  duration_minutes INT NOT NULL,
  nombre_completo VARCHAR(255) NOT NULL,
  cargo VARCHAR(255) NOT NULL,
  telefono VARCHAR(50) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_staff_date_time (staff_id, date, time)
  -- En Planetscale muchas veces se evitan FOREIGN KEY, por eso no se declara aquí
);
