/**
 * EL VALOR DE UNA CITA Y SU PAGO ADELANTADO.
 *
 * Es un dato OPERATIVO: lo que se acordó que va a pagar el paciente por esta
 * visita y lo que dejó pagado por adelantado. No genera venta, ni factura, ni
 * asiento — todo eso vive en su propio módulo, y separarlos fue una decisión
 * del proyecto.
 *
 * VIVE AQUÍ, fuera del controlador, porque entra por CINCO puertas y las cinco
 * tienen que tratarlo igual: al crear la cita, al asignar la atención, al
 * marcar asistencia, al corregirlo después (`service-value`) y al agendar desde
 * el chat del call center. Cada copia que se hizo de estas reglas acabó
 * olvidándose de una: la del PUT de la cita no sabía del pago adelantado y
 * dejaba fijar el precio sin comprobar el rol.
 */
/**
 * Formas de pago que acepta un adelanto. Es el espejo del enum del modelo
 * (Appointment.advanceMethod): si se añade una, va en los dos sitios.
 */
const FORMAS_DE_PAGO = ['efectivo', 'transferencia', 'tarjeta_credito', 'tarjeta_debito'];

/**
 * ¿Este rol puede poner o cambiar el VALOR de una cita (y su pago adelantado)?
 *
 * Quien VENDE la cita: administración, caja y —desde sep-2026— el call center.
 * Se le sumó porque cierra la cita por teléfono y cobra en el momento: es quien
 * sabe cuánto se acordó y si el paciente abonó o pagó entero. Sin esto lo
 * apuntaba en el motivo de la cita, donde no lo lee ningún reporte.
 *
 * MARKETING TAMBIÉN (sep-2026): cierra y cobra la cita desde el chat del CRM
 * igual que el call center —es supervisor de la bandeja—, y al editarla desde
 * ahí necesita tocar el valor, el canje y el abono con las mismas reglas. Sin
 * esto el servidor le descartaba en silencio lo que tecleara.
 *
 * Quien ATIENDE sigue fuera, que era el motivo original de esta guardia: el
 * valor es lo que se le va a cobrar al paciente y un doctor no lo negocia desde
 * su seguimiento.
 */
const puedeFijarValor = (req) =>
  !!req.user?.isSuperAdmin || ['admin', 'administrador', 'cajero', 'call_center', 'marketing'].includes(req.role);

/**
 * Aplica sobre la cita el valor acordado y/o el canje que venga en el cuerpo de
 * la petición. Devuelve `true` si tocó algo.
 *
 * Vive aparte porque entra por TRES puertas —al asignar la atención, al marcar
 * asistencia y al corregirlo después— y las tres tienen que tratarlo igual: un
 * canje deja el importe en 0, y cualquier cambio deja registrado quién fue.
 *
 * Los campos son OPCIONALES: si no vienen, la cita se queda como estaba. Eso es
 * lo que permite que recepción reciba al paciente sin saber todavía el importe
 * y lo anote más tarde, sin que el flujo se lo exija.
 */
function aplicarValorDeCita(apt, body, req, serviciosDeLaCita) {
  if (!puedeFijarValor(req)) return false;

  let traeCanje = body.isCanje !== undefined;
  let traeCortesia = body.isCortesia !== undefined;
  const traeValor = body.agreedValue !== undefined;
  const traeAdelanto =
    body.advancePayment !== undefined
    || body.advanceAmount !== undefined
    || body.advanceMethod !== undefined;
  const traeSinCobro = Array.isArray(body.noChargeServices);
  if (!traeCanje && !traeCortesia && !traeValor && !traeAdelanto && !traeSinCobro) return false;

  /**
   * CANJE / CORTESÍA POR SERVICIO (oct-2026). Con varios servicios en la visita,
   * cada uno puede ir sin cobro por su lado, y de ahí sale la marca de la
   * visita: todos sin cobro → la visita es canje (o cortesía si todos lo son);
   * alguno se cobra → la visita se cobra. Con UN solo servicio la lista sobra:
   * lo dice la marca de la visita de siempre.
   *
   * `serviciosDeLaCita` (ids) lo pasa quien llama cuando `apt` es un objeto
   * suelto (crear, editar); con una cita de verdad se leen de ella.
   */
  let marcaDerivada = null; // null = no decide; '' | 'canje' | 'cortesia'
  if (traeSinCobro) {
    const servicios = serviciosDeLaCita
      ? [...new Set(serviciosDeLaCita.map((s) => String(s?._id || s || '')).filter(Boolean))]
      : serviciosDeLaVisita(apt);
    const vistos = new Set();
    const lista = [];
    for (const e of body.noChargeServices) {
      const id = String(e?.serviceItem?._id || e?.serviceItem || '');
      const kind = e?.kind === 'cortesia' ? 'cortesia' : e?.kind === 'canje' ? 'canje' : '';
      if (!id || !kind || vistos.has(id) || !servicios.includes(id)) continue;
      vistos.add(id);
      lista.push({ serviceItem: id, kind });
    }
    if (servicios.length > 1) {
      apt.noChargeServices = lista;
      if (lista.length === servicios.length) {
        marcaDerivada = lista.every((e) => e.kind === 'cortesia') ? 'cortesia' : 'canje';
      } else {
        marcaDerivada = '';
      }
    } else {
      apt.noChargeServices = [];
      if (lista.length === 1) marcaDerivada = lista[0].kind;
    }
  }
  if (marcaDerivada !== null) {
    body = { ...body, isCanje: marcaDerivada === 'canje', isCortesia: marcaDerivada === 'cortesia' };
    traeCanje = true;
    traeCortesia = true;
  } else if (body.isCanje === true || body.isCortesia === true) {
    // La visita ENTERA sin cobro (pantallas sin selector por servicio): la
    // marca de la visita ya lo dice de todos, la lista sobra.
    apt.noChargeServices = [];
  }

  /**
   * PAGO POR ADELANTADO. `advancePayment` manda ('' | 'abono' | 'total' |
   * 'prepagado') y `paidInAdvance` es su espejo, que se conserva porque ya lo
   * leía el Excel de citas — nadie debe escribirlo por su cuenta.
   *
   * «Total» no necesita importe aparte: lo pagado es el valor de la cita, y
   * duplicarlo en dos campos es la forma segura de que un día no cuadren.
   * «Prepagado» (sep-2026) es lo mismo de pagado, pero dicho ANTES de la
   * visita: el paciente ya dejó el pago completo por adelantado. Se resuelve
   * abajo, igual que 'total'.
   */
  if (traeAdelanto) {
    const modo = ['abono', 'total', 'prepagado'].includes(body.advancePayment)
      ? body.advancePayment
      : '';
    apt.advancePayment = modo;
    apt.paidInAdvance = modo !== '';
    /**
     * CÓMO pagó. Solo tiene sentido si pagó algo: sin adelanto se borra, para
     * que no quede «efectivo» colgado de una cita que no cobró nada.
     */
    apt.advanceMethod =
      modo && FORMAS_DE_PAGO.includes(body.advanceMethod) ? body.advanceMethod : '';
    if (modo === '') {
      apt.advanceAmount = 0;
    } else if (modo === 'abono') {
      const abonado = Number(body.advanceAmount);
      apt.advanceAmount = Number.isFinite(abonado) && abonado > 0 ? abonado : 0;
    }
    // 'total' se resuelve abajo, cuando ya se sabe el valor final de la cita.
  }

  /**
   * CANJE Y CORTESÍA (oct-2026) son excluyentes: marcar uno apaga el otro. Si
   * llegaran los dos marcados, gana el canje. Ninguno de los dos mete dinero:
   * el valor queda en 0 y no hay adelanto.
   */
  if (traeCortesia) apt.isCortesia = !!body.isCortesia;
  if (traeCanje) apt.isCanje = !!body.isCanje;
  if (traeCanje && apt.isCanje) apt.isCortesia = false;
  else if (traeCortesia && apt.isCortesia) apt.isCanje = false;
  const sinDinero = apt.isCanje || apt.isCortesia;

  if (sinDinero) {
    // Canje o cortesía = no entró dinero. Ver el comentario del modelo.
    apt.agreedValue = 0;
  } else if (traeValor) {
    const crudo = body.agreedValue;
    // '' y null significan "bórralo", no "cero": son lo que manda el formulario
    // cuando el campo se deja vacío.
    if (crudo === null || crudo === '') {
      apt.agreedValue = null;
    } else {
      const num = Number(crudo);
      if (!Number.isFinite(num) || num < 0) return false;
      apt.agreedValue = num;
    }
  }

  /**
   * «Pagó todo» = lo pagado ES el valor de la cita, y se resuelve al final para
   * que dé igual el orden en que lleguen los campos. Un canje no es un pago:
   * si no entró dinero, no hay adelanto que anotar.
   */
  if (sinDinero) {
    apt.advancePayment = '';
    apt.paidInAdvance = false;
    apt.advanceAmount = 0;
    apt.advanceMethod = '';
  } else if (apt.advancePayment === 'total' || apt.advancePayment === 'prepagado') {
    apt.advanceAmount = Number(apt.agreedValue) > 0 ? Number(apt.agreedValue) : 0;
  }

  apt.valueSetAt = new Date();
  apt.valueSetBy = req.user._id;
  /**
   * QUIÉN REGISTRÓ EL COBRO (sep-2026): cualquier puerta por la que mostrador
   * pone el dinero de la cita — crear, asignar la atención, marcar asistencia,
   * corregir el valor, agendar desde el chat — deja dicho quién fue. Antes solo
   * el modal de los items lo sellaba y "Cobró: …" no aparecía en la agenda.
   *
   * PERO SOLO SI ENTRÓ DINERO (sep-2026, a petición de la clínica). Con «No pagó
   * aún» (o un canje) la agenda decía «Cobró: <quien agendó>» y el resto del
   * equipo daba la cita por pagada. Sin pago, el sello se BORRA: si antes se
   * marcó pagada por error y se corrige, el «Cobró» tampoco puede quedarse.
   * Quién fijó el valor sigue en `valueSetBy`.
   */
  if (apt.advancePayment) {
    apt.chargeRegisteredBy = req.user._id;
    apt.chargeRegisteredByName = req.user.name || '';
    apt.chargeRegisteredAt = new Date();
  } else {
    apt.chargeRegisteredBy = null;
    apt.chargeRegisteredByName = '';
    apt.chargeRegisteredAt = null;
  }
  return true;
}

const idDe = (v) => String(v?._id || v || '');

/** Ids (texto) de los servicios de la visita: el principal y los adicionales. */
function serviciosDeLaVisita(apt) {
  const ids = [apt?.serviceItem, ...(apt?.additionalServices || []).map((s) => s?.serviceItem)]
    .map(idDe)
    .filter(Boolean);
  return [...new Set(ids)];
}

/**
 * ¿Este servicio de la cita va sin cobro? '' (se cobra) | 'canje' | 'cortesia'.
 * La marca de la visita manda sobre todos; si no, la lista por servicio. Una
 * entrada de un servicio que ya no está en la cita no cuenta.
 */
function tipoSinCobroDelServicio(apt, serviceItem) {
  if (apt?.isCanje) return 'canje';
  if (apt?.isCortesia) return 'cortesia';
  const id = idDe(serviceItem);
  if (!id || !serviciosDeLaVisita(apt).includes(id)) return '';
  const e = (apt?.noChargeServices || []).find((x) => idDe(x.serviceItem) === id);
  return e?.kind || '';
}

/**
 * Quita de la lista los servicios que ya no están en la cita y, si con eso la
 * marca de la visita deja de cuadrar, la recalcula. Para cuando se cambian los
 * servicios sin tocar el valor (la lista se quedaría colgando de uno que ya no
 * existe).
 */
function podarSinCobro(apt) {
  const servicios = serviciosDeLaVisita(apt);
  const antes = apt.noChargeServices || [];
  const quedan = antes.filter((e) => servicios.includes(idDe(e.serviceItem)));
  const lista = servicios.length > 1 ? quedan : [];
  if (lista.length === antes.length) return false;
  apt.noChargeServices = lista;
  // Si los que quedan son todos sin cobro (o el único que queda lo era), la
  // visita entera pasa a serlo.
  if (quedan.length && quedan.length === servicios.length) {
    apt.isCortesia = quedan.every((e) => e.kind === 'cortesia');
    apt.isCanje = !apt.isCortesia;
    apt.agreedValue = 0;
    apt.advancePayment = '';
    apt.paidInAdvance = false;
    apt.advanceAmount = 0;
    apt.advanceMethod = '';
  }
  return true;
}

module.exports = {
  puedeFijarValor,
  aplicarValorDeCita,
  serviciosDeLaVisita,
  tipoSinCobroDelServicio,
  podarSinCobro,
  FORMAS_DE_PAGO,
};
