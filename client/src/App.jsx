import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { AuthProvider, useAuth } from './context/AuthContext';
import { SocketProvider } from './context/SocketContext';
import PrivateRoute from './components/PrivateRoute';
import RoleRoute from './components/RoleRoute';
import Layout from './components/Layout';
import Spinner from './components/Spinner';
import ErrorBoundary from './components/ErrorBoundary';
import SlowNetworkNotice from './components/SlowNetworkNotice';
import { cargarPagina } from './utils/lazyPage';
import { DOCTOR_SPECIALTY_ROLES, roleSatisfies } from './utils/roles';
// Login va EAGER a propósito: es la primera pantalla y hacerla perezosa añadiría
// una petición extra en cadena justo antes de poder escribir el usuario.
import Login from './pages/Login';

// =============================================================================
//  CARGA PEREZOSA DE LAS PÁGINAS (code-splitting)
// =============================================================================
//  Antes, las ~90 páginas se importaban de forma estática y Vite las metía TODAS
//  en un único fichero. Medido el 30-jul-2026: `index-*.js` = 2 661 373 bytes.
//  Eso significa que la recepcionista descargaba el módulo de nómina, las
//  declaraciones del SRI, el kárdex, el editor de workflows (`reactflow`) y las
//  gráficas (`recharts`) ANTES de ver la pantalla de login — para luego no entrar
//  en ninguna de esas pantallas en todo el día.
//
//  Con `lazy()` cada página se convierte en su propio fichero que se descarga la
//  primera vez que alguien entra en esa ruta. El arranque solo paga el armazón
//  (router + contextos + Layout + Login) y lo que la ruta actual necesite.
//
//  REQUISITO: cada página debe tener `export default`. Si alguna pasa a export
//  nombrado, aquí hay que hacer `.then(m => ({ default: m.Nombre }))`.
//
//  ─────────────────────────────────────────────────────────────────────────────
//  PANTALLA EN BLANCO AL NAVEGAR (o al darle a "atrás") — por qué pasaba.
//
//  Cada despliegue genera los ficheros con un hash nuevo (`Analytics-BNSmvEiw.js`)
//  y borra los de la versión anterior. Una pestaña abierta desde antes del
//  despliegue sigue teniendo en memoria los nombres VIEJOS: al entrar en una
//  pantalla que aún no había visitado, el `import()` pide un fichero que ya no
//  existe (404), la promesa se rompe y —sin nadie que recoja ese error— React
//  desmonta el árbol entero. Resultado: pantalla en blanco y ahí se queda, hasta
//  recargar a mano. Justo lo que reportó el usuario.
//
//  `pagina()` recoge ese fallo y recarga UNA vez para coger la versión nueva (la
//  lógica y su porqué, en utils/lazyPage.js). Si aun así falla, lo pinta la
//  barrera de error en vez de dejar el hueco en blanco.
const pagina = (importar) => lazy(() => cargarPagina(importar));
const DashboardAdmin = pagina(() => import('./pages/dashboards/DashboardAdmin'));
const DashboardCajero = pagina(() => import('./pages/dashboards/DashboardCajero'));
const DashboardDoctor = pagina(() => import('./pages/dashboards/DashboardDoctor'));
const DashboardOptica = pagina(() => import('./pages/dashboards/DashboardOptica'));
const DashboardCallCenter = pagina(() => import('./pages/dashboards/DashboardCallCenter'));
const DashboardMarketing = pagina(() => import('./pages/dashboards/DashboardMarketing'));
const DashboardEnfermero = pagina(() => import('./pages/dashboards/DashboardEnfermero'));
const Patients = pagina(() => import('./pages/Patients'));
const PatientDetail = pagina(() => import('./pages/PatientDetail'));
const ScanReview = pagina(() => import('./pages/ScanReview'));
const Appointments = pagina(() => import('./pages/Appointments'));
const Inventory = pagina(() => import('./pages/Inventory'));
const TransferRequests = pagina(() => import('./pages/TransferRequests'));
const MiBodega = pagina(() => import('./pages/MiBodega'));
const Sales = pagina(() => import('./pages/Sales'));
const Invoices = pagina(() => import('./pages/Invoices'));
const VentaDetalle = pagina(() => import('./pages/VentaDetalle'));
const PurchaseInvoiceDetail = pagina(() => import('./pages/accounting/PurchaseInvoiceDetail'));
const InvoicingConfig = pagina(() => import('./pages/InvoicingConfig'));
const Users = pagina(() => import('./pages/Users'));
const AdminConfig = pagina(() => import('./pages/AdminConfig'));
const Clinics = pagina(() => import('./pages/Clinics'));
const Treatments = pagina(() => import('./pages/Treatments'));
const Referrals = pagina(() => import('./pages/Referrals'));
const Quotations = pagina(() => import('./pages/Quotations'));
const Marketing = pagina(() => import('./pages/Marketing'));
const Chats = pagina(() => import('./pages/Chats'));
const AppointmentAdvanceReview = pagina(() => import('./pages/AppointmentAdvanceReview'));
const CallLog = pagina(() => import('./pages/CallLog'));
const OpportunitiesGlobal = pagina(() => import('./pages/OpportunitiesGlobal'));
const Analytics = pagina(() => import('./pages/Analytics'));
const MessageTemplates = pagina(() => import('./pages/MessageTemplates'));
const WhatsappSpend = pagina(() => import('./pages/WhatsappSpend'));
const SavedReplies = pagina(() => import('./pages/SavedReplies'));
const Contacts = pagina(() => import('./pages/Contacts'));
const Segments = pagina(() => import('./pages/Segments'));
const SocialPlanner = pagina(() => import('./pages/SocialPlanner'));
const Campaigns = pagina(() => import('./pages/Campaigns'));
const Workflows = pagina(() => import('./pages/Workflows'));
const WorkflowEditor = pagina(() => import('./pages/WorkflowEditor'));
const RecycleBin = pagina(() => import('./pages/RecycleBin'));
const Attribution = pagina(() => import('./pages/Attribution'));
const Reputation = pagina(() => import('./pages/Reputation'));
const Scanner = pagina(() => import('./pages/Scanner'));
const PublicBooking = pagina(() => import('./pages/PublicBooking'));
const BookingConfig = pagina(() => import('./pages/BookingConfig'));
const CallCenterConfig = pagina(() => import('./pages/CallCenterConfig'));
const Commissions = pagina(() => import('./pages/Commissions'));
const CommissionDoctorDetail = pagina(() => import('./pages/CommissionDoctorDetail'));
const CommissionMarketingDetail = pagina(() => import('./pages/CommissionMarketingDetail'));
const Settings = pagina(() => import('./pages/Settings'));
const Reports = pagina(() => import('./pages/Reports'));
const DoctorTimes = pagina(() => import('./pages/DoctorTimes'));
// Métricas por doctor y por servicio (dic-2026).
const DoctorServicesReport = pagina(() => import('./pages/DoctorServicesReport'));
const Discounts = pagina(() => import('./pages/Discounts'));
const Rooms = pagina(() => import('./pages/Rooms'));
const Blocks = pagina(() => import('./pages/Blocks'));
const AccessBlocks = pagina(() => import('./pages/AccessBlocks'));
const ChartOfAccounts = pagina(() => import('./pages/accounting/ChartOfAccounts'));
const DataImport = pagina(() => import('./pages/accounting/DataImport'));
const CostCenters = pagina(() => import('./pages/accounting/CostCenters'));
const FiscalPeriods = pagina(() => import('./pages/accounting/FiscalPeriods'));
const JournalEntries = pagina(() => import('./pages/accounting/JournalEntries'));
const Ledger = pagina(() => import('./pages/accounting/Ledger'));
const TrialBalance = pagina(() => import('./pages/accounting/TrialBalance'));
const BankAccounts = pagina(() => import('./pages/accounting/BankAccounts'));
const BankMovements = pagina(() => import('./pages/accounting/BankMovements'));
const CashDeposits = pagina(() => import('./pages/accounting/CashDeposits'));
const CashBox = pagina(() => import('./pages/accounting/CashBox'));
const CashierCollections = pagina(() => import('./pages/accounting/CashierCollections'));
const Reconciliations = pagina(() => import('./pages/accounting/Reconciliations'));
const Suppliers = pagina(() => import('./pages/accounting/Suppliers'));
const ProveedorFicha = pagina(() => import('./pages/accounting/ProveedorFicha'));
const Payments = pagina(() => import('./pages/accounting/Payments'));
const PurchaseInvoices = pagina(() => import('./pages/accounting/PurchaseInvoices'));
const RetentionRules = pagina(() => import('./pages/accounting/RetentionRules'));
const CreditDebitNotes = pagina(() => import('./pages/accounting/CreditDebitNotes'));
const Warehouses = pagina(() => import('./pages/accounting/Warehouses'));
const InventoryCategories = pagina(() => import('./pages/accounting/InventoryCategories'));
const ConsolidatedInventory = pagina(() => import('./pages/accounting/ConsolidatedInventory'));
const PhysicalCounts = pagina(() => import('./pages/accounting/PhysicalCounts'));
const FixedAssets = pagina(() => import('./pages/accounting/FixedAssets'));
const FinancialReports = pagina(() => import('./pages/accounting/FinancialReports'));
const ManagementReports = pagina(() => import('./pages/accounting/ManagementReports'));
const PatientBalances = pagina(() => import('./pages/PatientBalances'));
const SriReports = pagina(() => import('./pages/accounting/SriReports'));
const SriDeclarations = pagina(() => import('./pages/accounting/SriDeclarations'));
const SriAnnexes = pagina(() => import('./pages/accounting/SriAnnexes'));
const Employees = pagina(() => import('./pages/accounting/Employees'));
const EmployeeLoans = pagina(() => import('./pages/accounting/EmployeeLoans'));
const Deductions = pagina(() => import('./pages/accounting/Deductions'));
const Payroll = pagina(() => import('./pages/accounting/Payroll'));
const CreditCardBatches = pagina(() => import('./pages/accounting/CreditCardBatches'));
const AuditLogs = pagina(() => import('./pages/accounting/AuditLogs'));
const AccountingDashboard = pagina(() => import('./pages/accounting/AccountingDashboard'));
const Kardex = pagina(() => import('./pages/accounting/Kardex'));
const CashFlow = pagina(() => import('./pages/accounting/CashFlow'));
const PayrollConfig = pagina(() => import('./pages/accounting/PayrollConfig'));
const Decimos = pagina(() => import('./pages/accounting/Decimos'));
const Checks = pagina(() => import('./pages/accounting/Checks'));
const CreditCards = pagina(() => import('./pages/accounting/CreditCards'));
const CardSettlements = pagina(() => import('./pages/accounting/CardSettlements'));
const SalesReports = pagina(() => import('./pages/accounting/SalesReports'));
const ProductSalesReport = pagina(() => import('./pages/accounting/ProductSalesReport'));
const CostosVentaReport = pagina(() => import('./pages/accounting/CostosVentaReport'));
const CashClosing = pagina(() => import('./pages/accounting/CashClosing'));
const CashClosingDetail = pagina(() => import('./pages/accounting/CashClosingDetail'));
const CashIncome = pagina(() => import('./pages/accounting/CashIncome'));
const AccountMapping = pagina(() => import('./pages/accounting/AccountMapping'));
const PeriodBalances = pagina(() => import('./pages/accounting/PeriodBalances'));
const Budgets = pagina(() => import('./pages/accounting/Budgets'));
const Receivables = pagina(() => import('./pages/accounting/Receivables'));
// Cuentas por cobrar / por pagar con estado de cuenta en PDF (nov-2026, pedido del contador).
const CarteraContraparte = pagina(() => import('./pages/accounting/CarteraContraparte'));
const CuentasPorCobrar = () => <CarteraContraparte side="AR" />;
const CuentasPorPagar = () => <CarteraContraparte side="AP" />;
const DeferredIncome = pagina(() => import('./pages/accounting/DeferredIncome'));
const RetentionVouchers = pagina(() => import('./pages/accounting/RetentionVouchers'));
const AccountingHealth = pagina(() => import('./pages/accounting/AccountingHealth'));
const Profitability = pagina(() => import('./pages/accounting/Profitability'));

/**
 * FACTURACIÓN (nov-2026): una sola lista, la de facturas. La pestaña «Ventas» era casi lo
 * mismo y se retiró; lo que solo estaba allí vive ahora en la página de detalle
 * (/ventas/:id: pagos, cobro del saldo, asientos, facturar) y en la propia lista (Excel, ZIP).
 *
 * /sales queda para el FORMULARIO de nueva venta (botón «Nueva venta» y `?cita=` de la
 * agenda), montado sobre la lista de facturas. Los enlaces viejos `/sales?doc=<venta>`
 * (libro mayor, caja, reportes) se redirigen al detalle.
 */
function Facturacion() {
  const location = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(location.search);
  if (location.pathname === '/sales') {
    const doc = params.get('doc');
    if (doc) return <Navigate to={`/ventas/${doc}`} replace />;
    if (!params.get('cita') && !location.state?.abrirNueva) return <Navigate to="/invoices" replace />;
  }
  const formulario = location.pathname === '/sales';
  const volver = () => navigate('/invoices', { replace: true });
  return (
    <>
      <Invoices onNewSale={() => navigate('/sales', { state: { abrirNueva: true } })} />
      {/* Con `?cita=` el propio formulario se abre al cargar la cita (como antes). */}
      {formulario && <Sales soloFormulario abrirNueva={!params.get('cita')} onCerrar={volver} onCobrado={volver} />}
    </>
  );
}

function SuperAdminRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user?.isSuperAdmin) return <Navigate to="/" replace />;
  return children;
}

// Dashboard por rol. Nadie ve un dashboard genérico: cada rol tiene el suyo.
// Contabilidad reutiliza el dashboard contable existente; el resto de roles
// tiene su propio componente de bienvenida (contenido específico se agrega luego).
function RoleDashboard() {
  const { role, user, loading } = useAuth();
  if (loading) return null;
  /**
   * QUIEN ATIENDE ARRANCA EN LA AGENDA, no en un dashboard.
   *
   * Doctores (con sus especialidades), óptica y enfermería trabajan el día
   * entero contra la agenda —a quién le toca ahora, quién está esperando— y su
   * dashboard es una pantalla de bienvenida sin nada que hacer: entrar por ahí
   * era un clic de más cada mañana. Al super-admin no se le toca: él sí necesita
   * la vista global aunque en esta sucursal figure como doctor.
   *
   * Vale para cualquier llegada a "/" (login, logo, rebote de RoleRoute), y no
   * puede dar bucle: los tres roles están admitidos en la ruta /appointments.
   */
  const arrancaEnLaAgenda = roleSatisfies(role, ['doctor', 'enfermero']) || role === 'optica';
  if (!user?.isSuperAdmin && arrancaEnLaAgenda) return <Navigate to="/appointments" replace />;
  if (!user?.isSuperAdmin && roleSatisfies(role, ['contabilidad'])) return <AccountingDashboard />;
  // Las especialidades usan el dashboard del doctor (WelcomeDashboard toma la
  // etiqueta del rol, así que cada una se saluda por su nombre). Sale de la lista
  // central: enumeradas a mano, 'cardiologia' se quedó fuera y caía en el
  // `default`, que es el dashboard de ADMINISTRADOR.
  if (role !== 'optica' && DOCTOR_SPECIALTY_ROLES.includes(role)) return <DashboardDoctor />;
  switch (role) {
    case 'cajero': return <DashboardCajero />;
    case 'doctor': return <DashboardDoctor />;
    case 'optica': return <DashboardOptica />;
    case 'call_center': return <DashboardCallCenter />;
    case 'marketing': return <DashboardMarketing />;
    case 'enfermero': return <DashboardEnfermero />;
    case 'administrador': case 'admin':
    default: return <DashboardAdmin />;
  }
}

/**
 * Lo que se ve mientras se descarga el fichero de una página perezosa. Con la
 * red de la clínica y los ficheros ya cacheados es casi imperceptible; en la
 * primera visita a una pantalla evita el fogonazo en blanco.
 */
function PageFallback() {
  return (
    <div className="flex items-center justify-center py-16 text-slate-400">
      <Spinner className="h-6 w-6" />
    </div>
  );
}

/**
 * Barrera del área de contenido. Se rearma al cambiar de ruta: si no, una pantalla
 * que falló dejaba el hueco con el error para siempre, aunque el usuario se fuera
 * a otra parte del menú.
 *
 * La `key` de la sucursal activa vuelve a montar la pantalla al cambiar de
 * sucursal: casi todas cargan sus datos una vez al montarse, y sin esto seguían
 * mostrando los de la sucursal anterior hasta recargar la página.
 */
function ContentBoundary({ children }) {
  const { pathname } = useLocation();
  const { activeClinic } = useAuth();
  return <ErrorBoundary key={activeClinic?._id || 'none'} resetKey={pathname}>{children}</ErrorBoundary>;
}

function AppRoutes() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/book/:token" element={<PublicBooking />} />
        <Route
          path="/*"
          element={
            <PrivateRoute>
              <Layout>
                {/* Suspense propio DENTRO del Layout: al navegar entre páginas se
                    recarga solo el contenido y el menú lateral se queda fijo, en
                    vez de desmontarse y volver a montarse en cada salto.
                    La barrera va POR FUERA del Suspense (es donde React entrega el
                    error de un import roto) y DENTRO del Layout, para que un fallo
                    de una pantalla no se lleve por delante el menú. */}
                <ContentBoundary>
                <Suspense fallback={<PageFallback />}>
              <Routes>
                <Route path="/" element={<RoleDashboard />} />

                <Route
                  path="/patients"
                  element={
                    // 'optica' va enumerada aparte porque en el cliente NO se
                    // expande desde 'doctor' (ver utils/roles.js). Entra aquí
                    // porque en óptica el paciente llega sin cita: lo registra el
                    // propio optómetra y lo atiende en el momento.
                    <RoleRoute roles={['admin', 'cajero', 'call_center', 'marketing', 'enfermero', 'optica', 'odontologia', 'odontologia_neurofocal', 'terapeuta']}>
                      <Patients />
                    </RoleRoute>
                  }
                />
                {/* Va antes de '/patients/:id' para que no se lea como un id. */}
                <Route
                  path="/patients/scan-review"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'call_center']}>
                      <ScanReview />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/patients/:id"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'doctor', 'optica', 'call_center', 'marketing', 'enfermero']}>
                      <PatientDetail />
                    </RoleRoute>
                  }
                />

                <Route
                  path="/appointments"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'doctor', 'optica', 'call_center', 'enfermero', 'marketing']}>
                      <Appointments />
                    </RoleRoute>
                  }
                />

                <Route
                  path="/inventory"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad']}>
                      <Inventory />
                    </RoleRoute>
                  }
                />
                {/* Solicitudes de traslado: piden los usuarios con punto de emisión que tiene
                    bodega; atienden admin y contabilidad (nov-2026). */}
                <Route
                  path="/transfer-requests"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad', 'cajero']}>
                      <TransferRequests />
                    </RoleRoute>
                  }
                />
                {/* Mi bodega: la del punto de emisión del usuario (sistema vs toma física). */}
                <Route
                  path="/my-warehouse"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad', 'cajero']}>
                      <MiBodega />
                    </RoleRoute>
                  }
                />

                <Route
                  path="/sales"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'contabilidad']}>
                      <Facturacion />
                    </RoleRoute>
                  }
                />

                <Route
                  path="/invoices"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'contabilidad']}>
                      <Facturacion />
                    </RoleRoute>
                  }
                />

                {/* Detalle completo de una factura/venta (se abre en pestaña nueva). */}
                <Route
                  path="/ventas/:id"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'contabilidad']}>
                      <VentaDetalle />
                    </RoleRoute>
                  }
                />

                {/* Detalle de una compra (se abre en pestaña nueva desde Compras). */}
                <Route
                  path="/accounting/purchases/:id"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad']}>
                      <PurchaseInvoiceDetail />
                    </RoleRoute>
                  }
                />

                <Route
                  path="/invoicing-config"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad']}>
                      <InvoicingConfig />
                    </RoleRoute>
                  }
                />

                <Route
                  path="/users"
                  element={
                    <RoleRoute roles={['admin']}>
                      <Users />
                    </RoleRoute>
                  }
                />

                {/* Personal por sucursal + espacios de la agenda */}
                <Route
                  path="/admin-config"
                  element={
                    <RoleRoute roles={['admin']}>
                      <AdminConfig />
                    </RoleRoute>
                  }
                />

                {/* Calendario y Citas unificados en /appointments */}
                <Route path="/calendar" element={<Navigate to="/appointments" replace />} />
                <Route
                  path="/treatments"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'marketing', 'enfermero']}>
                      <Treatments />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/referrals"
                  element={
                    <RoleRoute roles={['admin', 'marketing', 'cajero']}>
                      <Referrals />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/quotations"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'call_center', 'marketing']}>
                      <Quotations />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/marketing"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Marketing />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/chats"
                  element={
                    <RoleRoute roles={['admin', 'call_center', 'marketing']}>
                      <Chats />
                    </RoleRoute>
                  }
                />
                <Route path="/chats/payment-review/:patientId/:appointmentId" element={<RoleRoute roles={['admin', 'cajero', 'contabilidad', 'call_center', 'marketing']}><AppointmentAdvanceReview /></RoleRoute>} />
                <Route
                  path="/call-log"
                  element={
                    <RoleRoute roles={['admin', 'call_center', 'marketing']}>
                      <CallLog />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/opportunities"
                  element={
                    <RoleRoute roles={['admin', 'call_center', 'marketing']}>
                      <OpportunitiesGlobal />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/analytics"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Analytics />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/message-templates"
                  element={
                    <RoleRoute roles={['admin', 'marketing', 'call_center']}>
                      <MessageTemplates />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/whatsapp-spend"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <WhatsappSpend />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/saved-replies"
                  element={
                    <RoleRoute roles={['admin', 'call_center', 'marketing']}>
                      <SavedReplies />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/contacts"
                  element={
                    <RoleRoute roles={['admin', 'call_center', 'marketing']}>
                      <Contacts />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/segments"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Segments />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/social"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <SocialPlanner />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/campaigns"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Campaigns />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/workflows"
                  element={
                    <RoleRoute roles={['admin', 'marketing', 'call_center']}>
                      <Workflows />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/workflows/new"
                  element={
                    <RoleRoute roles={['admin', 'marketing', 'call_center']}>
                      <WorkflowEditor />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/workflows/:id/edit"
                  element={
                    <RoleRoute roles={['admin', 'marketing', 'call_center']}>
                      <WorkflowEditor />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/recycle-bin"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <RecycleBin />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/attribution"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Attribution />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/reputation"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Reputation />
                     </RoleRoute>
                   }
                 />
                 {/* «Tareas» salió de la ruta y del menú (sep-2026): no se usaba.
                     Las tareas de agente se siguen creando desde el chat (panel
                     de tareas) con /agent-tasks; el modelo y la API quedan. */}
                 {/* Escáner de documentos: sin RoleRoute, es para todos los usuarios. */}
                 <Route path="/scanner" element={<Scanner />} />
                <Route
                  path="/booking-config"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <BookingConfig />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/call-center-config"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <CallCenterConfig />
                    </RoleRoute>
                  }
                />
                <Route path="/commission-rules" element={<Navigate to="/" replace />} />
                <Route
                  path="/discounts"
                  element={
                    <RoleRoute roles={['admin', 'cajero', 'contabilidad']}>
                      <Discounts />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/rooms"
                  element={
                    <RoleRoute roles={['admin']}>
                      <Rooms />
                    </RoleRoute>
                  }
                />
                {/* Bloqueos de horario: administración y marketing los
                    gestionan (espejo de las rutas /time-blocks). */}
                <Route
                  path="/blocks"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Blocks />
                    </RoleRoute>
                  }
                />

                <Route
                  path="/clinics"
                  element={
                    <SuperAdminRoute>
                      <Clinics />
                    </SuperAdminRoute>
                  }
                />

                <Route
                  path="/commissions"
                  element={
                    // Marketing entra solo al apartado de marketing (la página
                    // esconde el de doctores); el super-admin pasa siempre.
                    <RoleRoute roles={['marketing']}>
                      <Commissions />
                    </RoleRoute>
                  }
                />
                {/* Detalle de marketing: los pacientes de un agente de call center (o todos). */}
                <Route
                  path="/commissions/marketing/:agentId"
                  element={
                    <RoleRoute roles={['marketing']}>
                      <CommissionMarketingDetail />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/commissions/:doctorId"
                  element={
                    <SuperAdminRoute>
                      <CommissionDoctorDetail />
                    </SuperAdminRoute>
                  }
                />

                <Route
                  path="/access-blocks"
                  element={
                    <SuperAdminRoute>
                      <AccessBlocks />
                    </SuperAdminRoute>
                  }
                />

                {/* Contabilidad */}
                <Route path="/patient-balances" element={<RoleRoute roles={['admin', 'contabilidad', 'cajero']}><PatientBalances /></RoleRoute>} />
                {[
                  ['dashboard', AccountingDashboard],
                  ['kardex', Kardex],
                  ['cash-flow', CashFlow],
                  ['payroll-config', PayrollConfig],
                  ['decimos', Decimos],
                  ['checks', Checks],
                  ['cards', CreditCards],
                  ['chart', ChartOfAccounts],
                  ['data-import', DataImport],
                  ['account-mapping', AccountMapping],
                  ['cost-centers', CostCenters],
                  ['periods', FiscalPeriods],
                  ['journal', JournalEntries],
                  ['ledger', Ledger],
                  ['trial-balance', TrialBalance],
                  ['period-balances', PeriodBalances],
                  ['banks', BankAccounts],
                  ['bank-movements', BankMovements],
                  ['cash', CashBox],
                  ['cashier-collections', CashierCollections],
                  ['cash-deposits', CashDeposits],
                  ['cash-closing', CashClosing],
                  ['reconciliations', Reconciliations],
                  ['suppliers', Suppliers],
                  ['suppliers/:id', ProveedorFicha],
                  ['payments', Payments],
                  ['cartera', Receivables],
                  ['cuentas-por-cobrar', CuentasPorCobrar],
                  ['cuentas-por-pagar', CuentasPorPagar],
                  ['deferred-income', DeferredIncome],
                  ['purchases', PurchaseInvoices],
                  ['credit-debit-notes', CreditDebitNotes],
                  ['retention-rules', RetentionRules],
                  ['retention-vouchers', RetentionVouchers],
                  ['accounting-health', AccountingHealth],
                  ['profitability', Profitability],
                  ['warehouses', Warehouses],
                  ['inv-categories', InventoryCategories],
                  ['inv-consolidated', ConsolidatedInventory],
                  ['counts', PhysicalCounts],
                  ['assets', FixedAssets],
                  ['financial-reports', FinancialReports],
                  ['management-reports', ManagementReports],
                  ['budgets', Budgets],
                  ['sri-reports', SriReports],
                  ['sri-declarations', SriDeclarations],
                  ['sri-annexes', SriAnnexes],
                  ['employees', Employees],
                  ['loans', EmployeeLoans],
                  ['deductions', Deductions],
                  ['payroll', Payroll],
                  ['credit-card-batches', CreditCardBatches],
                  ['card-settlements', CardSettlements],
                  ['sales-reports', SalesReports],
                  // Reporte de ventas de UN producto (se abre desde Bodegas → Existencias).
                  ['product-sales', ProductSalesReport],
                  // Costos de venta por mes y categoría (como el de Contífico).
                  ['costos-venta', CostosVentaReport],
                  ['audit-logs', AuditLogs],
                // eslint-disable-next-line no-unused-vars -- Comp se utiliza como componente JSX.
                ].map(([path, Comp]) => (
                  <Route
                    key={path}
                    path={`/accounting/${path}`}
                    element={
                      <RoleRoute roles={['admin', 'contabilidad']}>
                        <Comp />
                      </RoleRoute>
                    }
                  />
                ))}

                {/* Caja e ingresos (oct-2026): el cuadre de caja, vales y traspasos al banco. */}
                <Route
                  path="/cash-income"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad', 'cajero']}>
                      <CashIncome />
                    </RoleRoute>
                  }
                />
                {/* Caja (apertura/cierre) accesible también al cajero */}
                <Route
                  path="/cash-register"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad', 'cajero', 'marketing']}>
                      <CashClosing />
                    </RoleRoute>
                  }
                />
                {/* Detalle de una caja (se abre en pestaña nueva desde el historial) */}
                <Route
                  path="/cash-register/:id"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad', 'cajero', 'marketing']}>
                      <CashClosingDetail />
                    </RoleRoute>
                  }
                />

                <Route path="/settings" element={<Settings />} />
                <Route
                  path="/reports"
                  element={
                    <RoleRoute roles={['admin', 'marketing']}>
                      <Reports />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/doctor-times"
                  element={
                    <RoleRoute roles={['admin', 'marketing', 'call_center']}>
                      <DoctorTimes />
                    </RoleRoute>
                  }
                />
                <Route
                  path="/doctor-services"
                  element={
                    <RoleRoute roles={['admin', 'contabilidad', 'marketing']}>
                      <DoctorServicesReport />
                    </RoleRoute>
                  }
                />

                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
                </Suspense>
                </ContentBoundary>
              </Layout>
            </PrivateRoute>
          }
        />
      </Routes>
    </Suspense>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <SocketProvider>
          {/* zIndex 20000: los toasts (sobre todo errores) deben verse ENCIMA de los
              modales (z-9999) y de los dropdowns (z-10001), nunca tapados. */}
          <Toaster position="top-right" containerStyle={{ zIndex: 20000 }} toastOptions={{ duration: 3000, error: { duration: 6000 } }} />
          <AppRoutes />
          <SlowNetworkNotice />
        </SocketProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}
