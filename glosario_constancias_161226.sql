-- Glosario de OS INNOVACI — manual de Constancias de Academia
-- Reportado por Joaquín (16/12/2026): al preguntar en el Glosario sobre las
-- constancias de participación, aprobación y acreditación, no contestaba y
-- remitía a "un manual específico". El motivo es que ese manual no existía
-- entre los documentos del glosario. Este script lo crea.
--
-- Córrelo completo en Supabase → SQL Editor. Es idempotente: se puede volver
-- a correr y simplemente reemplaza las secciones por la versión nueva.

insert into glosario_documentos (id, tipo, titulo, descripcion, version, activo)
values (
  'c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710',
  'manual',
  'Constancias de Academia — cuál le toca a cada quién y cuándo se emite',
  'Las tres constancias (Participación, Aprobación, Acreditación), qué certifica cada una, qué nivel de acceso la recibe, los requisitos, la vigencia del laboratorio y qué hacer cuando no le toca ninguna.',
  '1.0', true)
on conflict (id) do update
  set titulo = excluded.titulo,
      descripcion = excluded.descripcion,
      version = excluded.version,
      activo = true;

delete from glosario_secciones
where documento_id = 'c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710';

insert into glosario_secciones (documento_id, orden, numero_seccion, titulo_seccion, contenido) values

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 1, '1', 'Las tres constancias y qué certifica cada una',
'En Academia Innovaci existen TRES constancias distintas y no son intercambiables. Constancia de PARTICIPACIÓN: certifica asistencia. Se otorga a quien cumplió el 80% de asistencia a las sesiones en vivo. No tiene valor curricular. Constancia de APROBACIÓN: certifica conocimiento teórico. Se otorga a quien aprobó el examen final con mínimo 80 de 100. Aplica a los cursos 24/7 de acceso Esencial. Constancia de ACREDITACIÓN: certifica desempeño práctico y es la única con valor curricular. Se otorga a quien aprobó el 80% de las prácticas en el laboratorio virtual. Aplica a los accesos Plus y Premium.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 2, '2', 'Cuál constancia le toca según el nivel de acceso',
'Acceso ESENCIAL en curso EN VIVO: le toca la constancia de Participación, por asistencia. El Esencial no incluye laboratorio virtual, así que no tiene prácticas que evaluar ni puede obtener Acreditación. Acceso ESENCIAL en curso 24/7: le toca la constancia de Aprobación, por examen. No se registra asistencia en los cursos 24/7 porque no hay sesiones en vivo. Acceso PLUS y PREMIUM: le toca la constancia de ACREDITACIÓN, por prácticas. Esa es la constancia con la que se vende el producto y es la razón por la que el Plus cuesta más que el Esencial.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 3, '3', 'Regla para Plus y Premium: primero Acreditación, Participación solo como salida',
'Regla fijada por Dirección el 16 de diciembre de 2026. A un Plus o Premium la app NO le libera de entrada la constancia de Participación, porque su constancia es la de Acreditación. La de Participación solo se abre cuando se cumplen las tres condiciones al mismo tiempo: 1) ya se le venció el acceso al laboratorio virtual, es decir ya perdió la oportunidad de acreditar; 2) no alcanzó el 80% de prácticas; y 3) sí cumplió el 80% de asistencia. Si el alumno acredita, la constancia de Participación queda cerrada: NO se emiten las dos. El motivo de esperar al vencimiento es no quemarle al alumno la Acreditación, que vale más, por haber emitido antes de tiempo una constancia menor. En la app el botón de Participación aparece deshabilitado con el motivo escrito debajo; cuando se habilita, procede emitirla sin pedir autorización caso por caso.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 4, '4', 'Requisitos exactos de cada constancia',
'PARTICIPACIÓN: 80% o más de asistencia a las sesiones de la generación. Solo aplica a cursos en vivo. Para Plus y Premium además aplica la regla de la sección 3. APROBACIÓN: calificación de examen final de 80 o más sobre 100, capturada en la ficha del participante en el campo Resultado de examen. Solo aplica a Esencial en cursos 24/7; el alumno presenta el examen en la plataforma y reporta su resultado. ACREDITACIÓN: 80% o más de las prácticas de laboratorio aprobadas. Solo accesos Plus y Premium. Si el curso no tiene prácticas definidas en el catálogo, nadie de esa generación puede acreditar: eso se corrige en el catálogo del curso, no en la constancia.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 5, '5', 'Vigencia del acceso al laboratorio: desde cuándo y cuántos días',
'Los días de vigencia del laboratorio virtual y las prácticas, fijados por Dirección el 16 de diciembre de 2026. Diplomado EN VIVO: 15 días después de la última sesión. Diplomado 24/7: 30 días a partir de la fecha de envío del acceso. Taller EN VIVO: 15 días a partir de la sesión. Taller 24/7: 15 días a partir de la fecha de envío de los accesos. Curso empresarial: 7 días después de la última sesión. Cursos desde cero 24/7 (NOI 11, COI 10, COI 11): 30 días a partir del envío del acceso. La diferencia clave es desde cuándo se cuenta: en los cursos en vivo y empresariales se cuenta desde la última sesión, que es una fecha compartida por toda la generación; en los 24/7 se cuenta desde el día en que se le mandó el acceso a ESA persona, porque cada quien compra en un momento distinto. Si los accesos se mandan tarde, el reloj arranca tarde.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 6, '6', 'Plazo de 72 horas para evaluar prácticas',
'En cuanto se le vence el acceso al laboratorio a un participante Plus o Premium, Capacitación tiene 72 horas para evaluar sus prácticas y poder emitir su constancia. Ese plazo se cuenta en días HÁBILES: no cuentan sábados ni domingos. La pantalla Academia, pestaña Evaluaciones, muestra la cola de pendientes con el tiempo transcurrido y marca en rojo lo que ya pasó del plazo.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 7, '7', 'Cuando no le toca ninguna constancia',
'Hay participantes que no van a cumplir el mínimo de ninguna constancia: curso vencido, sin asistencia y sin prácticas. Para esos existe la acción Finalizar sin constancia en la ficha del participante, con un motivo obligatorio: No acreditado o Baja. No crea ninguna constancia falsa; solo marca la inscripción como cerrada para que deje de aparecer como pendiente en el resumen y en la lista de participantes. Es reversible desde la misma ficha.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 8, '8', 'Cómo se emite y se envía en la app',
'Se emite desde la ficha del participante, en la sección Constancia, con el botón de la constancia que corresponda. Los botones que no aplican al nivel de acceso del alumno no aparecen, y los que aplican pero todavía no proceden salen deshabilitados con el motivo escrito. Una vez emitida, la constancia aparece listada con su folio y su PDF. Para entregarla hay tres caminos: Enviar por WhatsApp, que abre el mensaje ya redactado y marca la constancia como enviada; Copiar plantilla, que copia el mismo mensaje con la liga de descarga para poder editarlo antes de mandarlo y NO lo marca como enviado; y Marcar como enviada, para cuando se entregó por otro medio. La liga de descarga que se genera dura 7 días. Marcar una constancia como enviada archiva al participante, y cuando todos los de una generación quedan archivados se archiva la generación completa.'),

('c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710', 9, '9', 'Folio y validación de la constancia',
'Cada constancia lleva un folio con el formato SISTEMA+VERSIÓN-GENERACIÓN-ACCESO-CONSECUTIVO-ALEATORIO, por ejemplo NOI11-GMAY26-P-001-7XQK2. La constancia incluye un código QR que lleva a la página pública de verificación, donde cualquiera puede confirmar que el documento es auténtico capturando el folio y el primer apellido. La validez es institucional, de Grupo Innovaci: no son constancias con registro STPS ni CONOCER.');

-- Comprobación
select d.titulo, count(s.id) as secciones
from glosario_documentos d
left join glosario_secciones s on s.documento_id = d.id
where d.id = 'c1a2b3d4-e5f6-4a71-8b92-c3d4e5f6a710'
group by d.titulo;
