const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const { emitToClinic } = require('../realtime');
const { saneaSueroPlano } = require('../utils/suero');
const { sincronizarServiciosInventario } = require('../utils/serviciosInventario');
const { companyOfClinic } = require('../utils/companies');
const { veTodasLasEmpresas } = require('../utils/clinicScope');

/**
 * Catálogo de servicios de agenda: uno por EMPRESA (oct-2026), compartido por
 * todas sus sucursales. Ver el modelo.
 */

// Paleta de la que salen los colores de los servicios nuevos, para que la lista
// no acabe siendo toda del mismo verde.
const COLORES = [
  '#0f766e', '#0369a1', '#7c3aed', '#be123c', '#b45309',
  '#15803d', '#a21caf', '#0e7490', '#4d7c0f', '#9f1239',
];

const colorPorNombre = (nombre) => {
  let h = 0;
  for (const c of String(nombre)) h = (h * 31 + c.charCodeAt(0)) % 100000;
  return COLORES[h % COLORES.length];
};

// GET /appointment-service-items?all=1
// Sin `all`, lo que se ofrece al agendar y al derivar: los activos que salen de
// un SERVICIO del inventario (oct-2026, ver utils/serviciosInventario.js). Con
// `all`, todos —también los del catálogo viejo—, para quien tiene que leer
// citas ya agendadas (duraciones, colores, nombres).
exports.list = async (req, res) => {
  try {
    await sincronizarServiciosInventario().catch((err) => {
      console.error('[servicios agenda] no se pudo sincronizar con el inventario:', err.message);
    });
    // Cada empresa ofrece SU catálogo: el de la sucursal donde se agenda (`?clinic=`,
    // el call center agenda en otra empresa) o el de la activa. Con `all` se leen
    // citas ya agendadas, que pueden ser de cualquier empresa: van todos.
    // `clinic=all`: los de todas las empresas, para el filtro de la agenda de call
    // center y marketing (dic-2026).
    const deTodas = req.query.clinic === 'all' && veTodasLasEmpresas(req);
    const pedida = req.query.clinic === 'all' ? null : req.query.clinic;
    const company = deTodas ? null : await companyOfClinic(pedida || req.clinicId);
    const filtro = req.query.all ? {} : { active: true, product: { $ne: null }, ...(company ? { company } : {}) };
    const items = await AppointmentServiceItem.find(filtro)
      // Solo lo que se usa en pantalla: son cerca de mil y el servidor no
      // comprime las respuestas.
      .select('-createdBy -clinic -slug -createdAt -updatedAt -__v')
      // Lo más usado primero: quien agenda encuentra en dos letras lo de siempre.
      .sort({ usageCount: -1, name: 1 })
      .lean();
    res.json(items);
  } catch (error) {
    res.status(500).json({ message: 'Error al listar servicios', error: error.message });
  }
};

/**
 * POST /appointment-service-items — crear al vuelo desde el formulario de cita.
 *
 * Es BUSCAR-O-CREAR: si ya existe uno con el mismo nombre (ignorando tildes y
 * mayúsculas) se devuelve ese en vez de un error de duplicado. Dos recepcionistas
 * escribiendo «Ecocardiograma» a la vez tienen que acabar con UN servicio, no
 * con un 500 en la cara de la segunda.
 */
exports.create = async (req, res) => {
  try {
    const name = String(req.body.name || '').replace(/\s+/g, ' ').trim();
    if (!name) return res.status(400).json({ message: 'El nombre del servicio es requerido' });
    if (name.length > 80) return res.status(400).json({ message: 'El nombre es demasiado largo' });

    const slug = AppointmentServiceItem.slugify(name);
    const company = await companyOfClinic(req.clinicId);
    const existente = await AppointmentServiceItem.findOne({ company, slug });
    if (existente) {
      // Si estaba desactivado, volver a usarlo lo reactiva: es lo que quería
      // quien lo está escribiendo.
      if (!existente.active) {
        existente.active = true;
        await existente.save();
      }
      return res.json(existente);
    }

    const item = await AppointmentServiceItem.create({
      clinic: req.clinicId,
      company,
      name,
      slug,
      color: req.body.color || colorPorNombre(name),
      nursingService: !!req.body.nursingService,
      createdBy: req.user?._id,
    });
    // El resto de pantallas abiertas lo ven aparecer sin recargar.
    emitToClinic(req.clinicId, 'appointmentServiceItem:created', item);
    res.status(201).json(item);
  } catch (error) {
    // Carrera entre dos peticiones simultáneas: gana la primera y la segunda
    // devuelve el que quedó, no un error.
    if (error.code === 11000) {
      const item = await AppointmentServiceItem.findOne({
        company: await companyOfClinic(req.clinicId),
        slug: AppointmentServiceItem.slugify(req.body.name),
      });
      if (item) return res.json(item);
    }
    res.status(500).json({ message: 'Error al crear el servicio', error: error.message });
  }
};

// PUT /appointment-service-items/:id — solo admin (renombrar, color, enfermería).
exports.update = async (req, res) => {
  try {
    const item = await AppointmentServiceItem.findById(req.params.id);
    if (!item) return res.status(404).json({ message: 'Servicio no encontrado' });

    if (req.body.name !== undefined) {
      const name = String(req.body.name).replace(/\s+/g, ' ').trim();
      if (!name) return res.status(400).json({ message: 'El nombre del servicio es requerido' });
      // El de un servicio del inventario se cambia en el inventario: renombrarlo
      // aquí lo desengancharía de su producto en la siguiente sincronización.
      if (item.product && name !== item.name) {
        return res.status(400).json({ message: 'Este servicio sale del inventario: cámbiale el nombre desde Inventario.' });
      }
      const slug = AppointmentServiceItem.slugify(name);
      const choque = await AppointmentServiceItem.findOne({ company: item.company, slug, _id: { $ne: item._id } });
      if (choque) return res.status(409).json({ message: `Ya existe el servicio «${choque.name}»` });
      item.name = name;
      item.slug = slug;
    }
    if (req.body.color !== undefined) item.color = req.body.color;
    if (req.body.nursingService !== undefined) item.nursingService = !!req.body.nursingService;
    if (req.body.active !== undefined) item.active = !!req.body.active;
    if (req.body.durationMinutes !== undefined) {
      // Se acota aquí y no solo en el modelo para dar un mensaje entendible: un
      // ValidationError de mongoose en la cara del administrador no dice nada.
      const min = Math.round(Number(req.body.durationMinutes) || 0);
      if (!Number.isFinite(min) || min < 0 || min > 480) {
        return res.status(400).json({ message: 'La duración debe estar entre 0 y 480 minutos.' });
      }
      item.durationMinutes = min;
    }
    /**
     * SUERO DE SERIE. Se sanea contra el catálogo de sueroterapia por la MISMA
     * función que la receta (`utils/suero.js`): así la ampolla se guarda con su
     * código y, al aplicarla, se encuentra en el inventario y se descuenta. Una
     * plantilla guardada sin código sería un suero que no mueve stock nunca, y
     * eso no se ve hasta que alguien cuadra la percha.
     *
     * Sin ninguna ampolla se APAGA. Un suero vacío es media bolsa de cloruro que
     * nadie pidió, y dejarlo encendido llenaría la ficha de líneas en blanco
     * cada vez que se agenda el servicio.
     */
    if (req.body.autoSerum !== undefined) {
      const limpio = saneaSueroPlano(req.body.autoSerum);
      // Apagarlo NO borra la composición: el administrador que lo desmarca por
      // una temporada no tiene que volver a escoger las ampollas. Los campos se
      // copian uno a uno —y no el objeto entero— porque `autoSerum` es una ruta
      // anidada, no un subdocumento: reasignarla con lo que devuelve su propio
      // getter deja a mongoose intentando castear su envoltorio.
      const previo = item.toObject().autoSerum || {};
      const base = limpio?.serumBase || previo.base || {};
      item.autoSerum = {
        enabled: !!limpio && req.body.autoSerum?.enabled !== false,
        base: { name: base.name || '', volumeMl: base.volumeMl ?? null },
        components: limpio?.serumComponents || previo.components || [],
      };
    }

    await item.save();
    emitToClinic(req.clinicId, 'appointmentServiceItem:updated', item);
    res.json(item);
  } catch (error) {
    res.status(500).json({ message: 'Error al actualizar el servicio', error: error.message });
  }
};

/**
 * DELETE /appointment-service-items/:id — baja LÓGICA.
 * No se borra de verdad: las citas ya agendadas lo referencian y perderían el
 * nombre del servicio por el que vino el paciente.
 */
exports.remove = async (req, res) => {
  try {
    const item = await AppointmentServiceItem.findByIdAndUpdate(
      req.params.id,
      { active: false },
      { new: true }
    );
    if (!item) return res.status(404).json({ message: 'Servicio no encontrado' });
    emitToClinic(req.clinicId, 'appointmentServiceItem:updated', item);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar el servicio', error: error.message });
  }
};
