import Image from 'next/image';

export default function MealPlanNotice() {
  return (
    <section className="mx-auto grid max-w-7xl items-center gap-8 px-5 py-12 sm:px-8 lg:grid-cols-2 lg:py-20">
        <div className="text-center">
        <p className="text-xs font-bold uppercase tracking-widest text-moss-700">Netta’s Pantry · Ordering closed</p>
        <h1 className="mt-2 font-display text-2xl font-bold text-brand-plum sm:text-5xl">
          We’re taking a break for the winter harvest.
        </h1>
        <div className="mx-auto mt-4 max-w-2xl space-y-2 leading-7 text-ink/80">
          <p>During this time, we will be perfecting the customer experience and building the meal library.</p>
          <p>Thank you to everyone who has supported Netta’s Pantry this year.</p>
          <p className="font-semibold text-brand-plum">We’ll see you in 2027.</p>
      </div>
      </div>
      <Image src="/hero-image.png" alt="Chef Netta’s fried chicken" width={5712} height={4284}
        priority sizes="(max-width: 1023px) 90vw, 560px"
        className="mx-auto aspect-[4/3] w-full max-w-xl rounded-panel object-contain shadow-lift" />
    </section>
  );
}
